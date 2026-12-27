import { KNOBS, type SupportedModel } from "@/server/knobs";
import type { LlmProvider } from "@/server/llm";
import type { ContextEdit, ConversationContext } from "./context-edits";
import type { MessageId } from "./conversations";
import { answerSystemPrompt, refLine, summaryBlock } from "./prompt";
import type {
  ReplayExchange,
  ReplayStep,
  ReplayToolCall,
  ToolCallId,
} from "./steps";
import { answerTools } from "./tools";

// How much of the model's context a conversation takes, and what a request
// leaves out to make room. Pure: it works from loaded rows and never reads
// the database.

/** One model's limits, in its own tokens. */
export type ContextLimits = {
  /** The size to keep every request under. */
  budget: number;
  /** A question starting over this makes room first. */
  clearAbove: number;
  /** The newest tool results a clear keeps, or questions a summary keeps. */
  kept: number;
  /** The least a clear must free. */
  minClear: number;
};

export function contextLimits(model: SupportedModel): ContextLimits {
  const budget = KNOBS.contextBudgetTokens[model];

  return {
    budget,
    clearAbove: Math.floor(budget * KNOBS.clearAboveBudgetShare),
    kept: Math.floor(budget * KNOBS.keptBudgetShare),
    minClear: Math.floor(budget * KNOBS.minClearBudgetShare),
  };
}

/**
 * About how many of `provider`'s tokens `text` takes. An estimate and not a
 * count, because a count needs a call to the provider.
 */
export function estimateTokens(text: string, provider: LlmProvider): number {
  return Math.ceil(text.length / KNOBS.charactersPerToken[provider]);
}

/**
 * A rough size for the date and data source names that `questionText` adds
 * to each question. The real size varies with the names, but is too small
 * to matter here.
 */
const estimatedQuestionHeaderTokens = 30;

/**
 * About how many input tokens a request made from `context` takes on
 * `provider`.
 */
export function estimateRequest(
  { exchanges, edit, citedSources }: ConversationContext,
  provider: LlmProvider,
): number {
  const toolDefinitions = answerTools.map((tool) => tool.definition);

  let tokens =
    estimateTokens(answerSystemPrompt, provider) +
    estimateTokens(JSON.stringify(toolDefinitions), provider);

  if (edit?.summary) {
    const block = summaryBlock(edit.summary.text, citedSources);
    tokens += estimateTokens(block, provider);
  }
  for (const exchange of exchanges) {
    tokens += estimateExchange(exchange, { edit, provider });
  }

  return tokens;
}

/**
 * About how many of those tokens one exchange takes.
 *
 * Text we can read is estimated from its length. The model's own turns can't
 * be: they hold its thinking, which only the provider can decrypt, and the
 * encrypted text's length doesn't follow the thinking's. They count instead
 * as the output tokens the provider reported when it produced them, unless
 * the request leaves their thinking out.
 */
function estimateExchange(
  exchange: ReplayExchange,
  { edit, provider }: { edit: ContextEdit | null; provider: LlmProvider },
): number {
  let tokens =
    estimatedQuestionHeaderTokens + estimateTokens(exchange.question, provider);

  for (const step of exchange.steps) {
    // Another provider's thinking is never sent: its adapter skips it.
    const isWholeTurnSent =
      step.provider === provider &&
      isThinkingSent(exchange.messageId, step.step, edit);
    tokens += isWholeTurnSent
      ? step.outputTokens
      : estimateTokens(readableText(step), provider);

    for (const call of step.toolCalls) {
      tokens += estimateTokens(shownResult(call, edit), provider);
    }
  }

  return tokens;
}

/** A step's text and tool calls: all of its turn but the thinking. */
function readableText(step: ReplayStep): string {
  return step.parts
    .map((part) => {
      if (part.type === "text") return part.text;
      if (part.type === "tool_call") {
        return part.name + JSON.stringify(part.input);
      }
      return "";
    })
    .join("");
}

/**
 * Whether a request still sends the thinking of an answer's step: only from
 * the newest edit on. Thinking is tied to everything before it, so an edit
 * makes all earlier thinking stale.
 *
 * Anthropic would drop the stale blocks by itself. They are left out here so
 * that `estimateRequest` doesn't count them, and so that a drop Anthropic
 * reports always means something else changed. OpenAI would still read them:
 * leaving them out there too keeps one rule for every provider.
 *
 * "Before" means an older answer or an earlier step, not an earlier time. When
 * two answers run at once and one makes an edit, the other's thinking can be
 * sent although it is stale, or left out although it isn't: a step doesn't
 * record which edit its request had.
 */
export function isThinkingSent(
  messageId: MessageId,
  step: number,
  edit: ContextEdit | null,
): boolean {
  if (edit === null) return true;

  return messageId === edit.messageId
    ? step >= edit.step
    : messageId > edit.messageId;
}

/**
 * A tool call's result as a request shows it: in full, or once cleared, as a
 * note that says how to get it back. An error stays, and so does a result
 * shorter than its note. Empty while the call has no result.
 */
export function shownResult(
  call: ReplayToolCall,
  edit: ContextEdit | null,
): string {
  const output = call.output ?? "";
  if (call.status !== "succeeded" || !isCleared(call.id, edit)) return output;

  const note = clearedNote(output, call.sources);
  return note.length < output.length ? note : output;
}

function isCleared(id: ToolCallId, edit: ContextEdit | null): boolean {
  const clearedThrough = edit?.clearedThrough ?? null;
  return clearedThrough !== null && id <= clearedThrough;
}

/**
 * What stands in for a cleared result: its refs with their documents, then
 * the footer after its last block, which says where to continue reading or
 * which tags a filter left out. The wording is replayed like the prompt:
 * changing it changes old requests too.
 */
function clearedNote(
  output: string,
  sources: ReplayToolCall["sources"],
): string {
  if (sources.length === 0) {
    return "[Removed to save space. Run this call again if you need it.]";
  }

  const closeTag = "</document>";
  const footer = output
    .slice(output.lastIndexOf(closeTag) + closeTag.length)
    .trim();

  return [
    "[Removed to save space. You can still cite these refs for facts your earlier answers gave. To quote one, call open_ref with find:]",
    ...sources.map(refLine),
    ...(footer === "" ? [] : [footer]),
  ].join("\n");
}

/**
 * The tool call to clear through so that about `keepTokens` of results stay in
 * full, the newest ones. Null when they all fit, or when the ones that don't
 * are cleared already.
 *
 * Everything before the first result that doesn't fit goes too, even a small
 * one that would. The newest step's results always stay, whatever their size:
 * they are the ones a follow-up most likely needs.
 */
export function clearPoint(
  { exchanges, edit }: ConversationContext,
  { provider, keepTokens }: { provider: LlmProvider; keepTokens: number },
): ToolCallId | null {
  const steps = exchanges
    .flatMap((exchange) => exchange.steps)
    .filter((step) => step.toolCalls.length > 0)
    .toReversed();

  let tokens = 0;
  for (const [index, step] of steps.entries()) {
    for (const call of step.toolCalls.toReversed()) {
      tokens += estimateTokens(shownResult(call, edit), provider);

      const isNewestStep = index === 0;
      if (!isNewestStep && tokens > keepTokens) {
        return isCleared(call.id, edit) ? null : call.id;
      }
    }
  }
  return null;
}

/**
 * The last answer to summarize so that about `keepTokens` of finished
 * exchanges stay word for word, the newest ones. Null when they all fit.
 *
 * Everything before the first exchange that doesn't fit goes too. The newest
 * finished one always stays, whatever its size: a follow-up is most likely
 * about it.
 *
 * Exchanges count as the request holds them now, thinking included, although
 * the summary will make that thinking stale. Without it they could all seem to
 * fit in a request that is too big because of it, and nothing would shrink.
 */
export function summaryPoint(
  { exchanges, edit }: ConversationContext,
  { provider, keepTokens }: { provider: LlmProvider; keepTokens: number },
): MessageId | null {
  const finished = exchanges
    .filter((exchange) => exchange.answer !== null)
    .toReversed();

  let tokens = 0;
  for (const [index, exchange] of finished.entries()) {
    tokens += estimateExchange(exchange, { edit, provider });

    const isNewest = index === 0;
    if (!isNewest && tokens > keepTokens) {
      return exchange.messageId;
    }
  }
  return null;
}
