import type { DataSource } from "@/server/documents";
import { KNOBS, type SupportedModel } from "@/server/knobs";
import {
  LlmError,
  llmClientFor,
  textOf,
  type LlmClient,
  type LlmPart,
  type LlmTurn,
} from "@/server/llm";
import {
  finishAgentMessage,
  loadConversationScope,
  startExchange,
  type Conversation,
  type MessageId,
} from "./conversations";
import { parseCitedRefs, refAt, refCount, refsFor } from "./citations";
import { contextLimits, type ContextLimits } from "./context";
import {
  fitContext,
  shrinkContext,
  type ContextEvent,
  type NextCall,
} from "./fit-context";
import { answerSystemPrompt } from "./prompt";
import { renderMessages } from "./replay";
import { finishToolCall, saveStep, startToolCalls } from "./steps";
import { allocatedRefCount, loadCitations, type Citation } from "./sources";
import { answerTools, runTool } from "./tools";

// The agent loop: one model call per step, each replaying the conversation
// from Postgres, until the model answers without calling a tool. Every step
// and tool result is saved before the next step reads it back, so what the
// model saw is exactly what the rows hold.

/** Longer questions are almost always pasted documents, not questions. */
const maxQuestionCharacters = 8_000;

/**
 * What the answer's own model calls used. The call that summarizes old
 * questions is not in it, and what that used is not saved.
 */
export type AnswerUsage = {
  /** Model calls made, the forced last one included. */
  steps: number;
  inputTokens: number;
  /** The part of `inputTokens` read from the prompt cache. */
  cachedInputTokens: number;
  outputTokens: number;
};

/** `error` is shown to the user: it never holds internal details. */
export type AnswerOutcome =
  | {
      kind: "answered";
      messageId: MessageId;
      answer: string;
      /** The refs the answer cites, in order, with what each points to. */
      citations: Citation[];
      usage: AnswerUsage;
    }
  | { kind: "failed"; messageId: MessageId; error: string; usage: AnswerUsage }
  | { kind: "cancelled"; messageId: MessageId; usage: AnswerUsage }
  | { kind: "invalid"; reason: string };

export type AnswerEvent =
  | ContextEvent
  | { type: "text"; delta: string }
  | { type: "tool"; name: string; input: unknown }
  | { type: "tool-result"; name: string; ok: true }
  // `error` is the reason the model received: safe to show, no internals.
  | { type: "tool-result"; name: string; ok: false; error: string }
  | { type: "done"; outcome: AnswerOutcome };

/** Why the question can't be asked, or null. */
export function questionError(question: string): string | null {
  if (question.trim() === "") return "The question is empty.";
  if (question.length > maxQuestionCharacters) {
    return `The question is over ${maxQuestionCharacters} characters.`;
  }
  return null;
}

/**
 * Answers `question` in the conversation, streaming text and tool activity
 * through `onEvent`. Once the question is saved, a failure finishes the
 * answer `failed` (logged) instead of throwing, unless the database itself
 * is down.
 *
 * Aborting `signal` stops the model call in flight; tools already running
 * finish or time out first, then the answer is marked `cancelled`.
 */
export async function answerQuestion({
  conversation,
  question,
  model = KNOBS.answerModel,
  signal,
  onEvent,
}: {
  conversation: Conversation;
  question: string;
  model?: SupportedModel;
  signal?: AbortSignal;
  onEvent?: (event: AnswerEvent) => void;
}): Promise<AnswerOutcome> {
  const invalid = questionError(question);
  if (invalid) return { kind: "invalid", reason: invalid };

  // Configuration errors, with messages of our own.
  let client: LlmClient;
  try {
    client = llmClientFor(model);
  } catch (error) {
    return { kind: "invalid", reason: errorMessage(error) };
  }

  const scope = await loadConversationScope(conversation);
  if (scope.length === 0) {
    return {
      kind: "invalid",
      reason: "None of this conversation's data sources exists any more.",
    };
  }

  const { agentMessageId } = await startExchange({
    conversationId: conversation.id,
    question,
  });
  const run: AnswerRun = {
    conversation,
    agentMessageId,
    client,
    limits: contextLimits(model),
    scope,
    signal,
    onEvent,
    usage: { steps: 0, inputTokens: 0, cachedInputTokens: 0, outputTokens: 0 },
  };

  let outcome: AnswerOutcome;
  try {
    outcome = await runSteps(run);
  } catch (error) {
    if (signal?.aborted) {
      outcome = await cancel(run);
    } else {
      console.error(`Answer ${agentMessageId} failed:`, error);
      outcome = await fail(run, "The answer failed.");
    }
  }

  onEvent?.({ type: "done", outcome });
  return outcome;
}

type AnswerRun = {
  conversation: Conversation;
  agentMessageId: MessageId;
  client: LlmClient;
  limits: ContextLimits;
  scope: DataSource[];
  signal?: AbortSignal;
  onEvent?: (event: AnswerEvent) => void;
  /** Added to after each saved step. */
  usage: AnswerUsage;
};

/**
 * Each step may call tools, until `fitContext` says the model must answer:
 * after `KNOBS.maxToolSteps` steps, or when the request is over the context
 * budget and nothing more can be cleared. That forced last step still sends
 * the tools, so the prompt stays the same and cached, but with tool choice
 * "none" and a note asking for the answer.
 *
 * A request can still be too long for the provider, since its size is only
 * estimated. Then the context is shrunk as far as it goes and the step runs
 * once more.
 */
async function runSteps(run: AnswerRun): Promise<AnswerOutcome> {
  for (let step = 0; ; step++) {
    if (run.signal?.aborted) {
      return cancel(run);
    }

    const nextCall: NextCall = {
      conversationId: run.conversation.id,
      messageId: run.agentMessageId,
      step,
      client: run.client,
      limits: run.limits,
      signal: run.signal,
      onEvent: run.onEvent,
    };

    let called = await callModel(run, nextCall);
    if (called.kind === "too_long" && (await shrinkContext(nextCall))) {
      called = await callModel(run, nextCall);
    }

    if (called.kind === "too_long") {
      return fail(
        run,
        "This question needs more text than the model can read at once. Ask something narrower.",
      );
    }

    if (called.kind === "ended") {
      return called.outcome;
    }

    const { turn, estimatedTokens, isFinalStep } = called;

    await saveStep({
      messageId: run.agentMessageId,
      step,
      forcedFinal: isFinalStep,
      provider: run.client.provider,
      model: run.client.model,
      parts: turn.parts,
      stop: turn.stop,
      estimatedInputTokens: estimatedTokens,
      inputTokens: turn.usage.inputTokens,
      cachedInputTokens: turn.usage.cachedInputTokens,
      outputTokens: turn.usage.outputTokens,
    });

    run.usage.steps += 1;
    run.usage.inputTokens += turn.usage.inputTokens;
    run.usage.cachedInputTokens += turn.usage.cachedInputTokens;
    run.usage.outputTokens += turn.usage.outputTokens;

    const decision = interpretTurn(turn, isFinalStep);

    if (decision.kind === "fail") {
      if (decision.logDetail) {
        console.error(`Answer ${run.agentMessageId}: ${decision.logDetail}`);
      }
      return fail(run, decision.error);
    }

    if (decision.kind === "answer") {
      return succeed(run, decision.answer);
    }

    // The next pass reads their results back through fitContext.
    await runTools(run, decision.calls, step);
  }
}

type ModelCall =
  | {
      kind: "called";
      turn: LlmTurn;
      estimatedTokens: number;
      isFinalStep: boolean;
    }
  // The provider rejected the request for its size.
  | { kind: "too_long" }
  | { kind: "ended"; outcome: AnswerOutcome };

/**
 * One model call, with whatever `fitContext` says its request holds. An abort
 * or any provider failure but a request that is too long ends the answer.
 *
 * Every request is rebuilt from Postgres, including this answer's earlier
 * steps and tool results, never from memory: the current question and last
 * week's are rendered by the same code from the same rows, and the model never
 * sees a result that wasn't saved.
 */
async function callModel(
  run: AnswerRun,
  nextCall: NextCall,
): Promise<ModelCall> {
  const {
    exchanges,
    edits,
    estimatedTokens,
    mustAnswer: isFinalStep,
  } = await fitContext(nextCall);

  const messages = renderMessages(exchanges, {
    dataSourceNames: run.scope.map((dataSource) => dataSource.name),
    forcedFinalNext: isFinalStep,
    edits,
  });

  try {
    const turn = await run.client.runTurn({
      system: answerSystemPrompt,
      tools: answerTools.map((tool) => tool.definition),
      messages,
      toolChoice: isFinalStep ? "none" : "auto",
      signal: run.signal,
      onTextDelta: (delta) => run.onEvent?.({ type: "text", delta }),
    });
    return { kind: "called", turn, estimatedTokens, isFinalStep };
  } catch (error) {
    // An abort surfaces as the SDK's own error, not as an LlmError.
    if (run.signal?.aborted) {
      return { kind: "ended", outcome: await cancel(run) };
    }

    if (!(error instanceof LlmError)) {
      throw error;
    }

    console.error(
      `Answer ${run.agentMessageId}: model call failed (${error.kind}):`,
      error,
    );

    return error.kind === "context_too_long"
      ? { kind: "too_long" }
      : {
          kind: "ended",
          outcome: await fail(run, "The model request failed."),
        };
  }
}

type ToolCallPart = Extract<LlmPart, { type: "tool_call" }>;

type TurnDecision =
  | { kind: "answer"; answer: string }
  | { kind: "run_tools"; calls: ToolCallPart[] }
  // `error` is shown to the user; `logDetail` only goes to the server log.
  | { kind: "fail"; error: string; logDetail?: string };

/**
 * What a turn means for the answer. The stop reason comes first: a refused or
 * cut-off turn fails even if it holds tool calls or text.
 */
function interpretTurn(turn: LlmTurn, isFinalStep: boolean): TurnDecision {
  if (turn.stop === "refused") {
    return { kind: "fail", error: "The model declined to answer." };
  }

  if (turn.stop === "max_tokens") {
    return { kind: "fail", error: "The answer was cut off." };
  }

  if (turn.stop === "other") {
    return {
      kind: "fail",
      error: "The model stopped unexpectedly.",
      logDetail: `the model stopped with "${turn.rawStop}".`,
    };
  }

  const calls = turn.parts.flatMap((part) =>
    part.type === "tool_call" ? [part] : [],
  );
  if (calls.length > 0) {
    return isFinalStep
      ? {
          kind: "fail",
          error: "The model kept calling tools after the last step.",
        }
      : { kind: "run_tools", calls };
  }

  // Only the last step's text is the answer: text written beside tool calls
  // ("Let me search…") streamed, but isn't stored as the answer.
  const answer = textOf(turn.parts).trim();

  return answer === ""
    ? { kind: "fail", error: "The model returned no answer." }
    : { kind: "answer", answer };
}

/**
 * Runs a step's tool calls at once and saves each result, so the next step's
 * replay finds every call answered.
 */
async function runTools(
  run: AnswerRun,
  calls: ToolCallPart[],
  step: number,
): Promise<void> {
  const planned = planToolCalls(
    calls,
    await allocatedRefCount(run.conversation.id),
  );

  const ids = await startToolCalls({
    messageId: run.agentMessageId,
    step,
    calls: planned.map(({ call, refs }) => ({
      callId: call.id,
      tool: call.name,
      input: call.input,
      refsAllocated: refs.length,
    })),
  });

  await Promise.all(
    planned.map(async ({ call, searchTopK, refs }, index) => {
      run.onEvent?.({ type: "tool", name: call.name, input: call.input });

      const result = await runTool(call.name, call.input, {
        dataSources: run.scope,
        conversationId: run.conversation.id,
        messageId: run.agentMessageId,
        searchTopK,
        refs,
      });
      await finishToolCall({
        id: ids[index],
        conversationId: run.conversation.id,
        status: result.ok ? "succeeded" : "errored",
        output: result.output,
        sources: result.sources ?? [],
      });

      run.onEvent?.(
        result.ok
          ? { type: "tool-result", name: call.name, ok: true }
          : {
              type: "tool-result",
              name: call.name,
              ok: false,
              error: result.output,
            },
      );
    }),
  );
}

type PlannedCall = { call: ToolCallPart; searchTopK: number; refs: string[] };

/**
 * What each of a step's calls gets, in call order: its share of the step's
 * search chunks, and its refs, continuing from `allocatedRefs`, the number
 * the conversation already handed out. A call whose refs would run past the
 * last one gets none, and its tool says the conversation is out of refs.
 */
function planToolCalls(
  calls: ToolCallPart[],
  allocatedRefs: number,
): PlannedCall[] {
  // Rounding up keeps each search at 1 chunk or more.
  const searches = calls.filter((call) => call.name === "semantic_search");
  const searchTopK = Math.ceil(
    KNOBS.searchChunksPerStep / Math.max(1, searches.length),
  );

  let nextRef = allocatedRefs;
  return calls.map((call) => {
    const count = refsFor(call.name, searchTopK);
    if (nextRef + count > refCount) return { call, searchTopK, refs: [] };

    const firstRef = nextRef;
    nextRef += count;

    const refs = Array.from({ length: count }, (_, i) => refAt(firstRef + i));
    return { call, searchTopK, refs };
  });
}

async function succeed(run: AnswerRun, answer: string): Promise<AnswerOutcome> {
  await finishAgentMessage({
    id: run.agentMessageId,
    status: "succeeded",
    content: answer,
    citedRefs: parseCitedRefs(answer),
  });

  return {
    kind: "answered",
    messageId: run.agentMessageId,
    answer,
    citations: await loadCitations(run.agentMessageId),
    usage: run.usage,
  };
}

async function fail(run: AnswerRun, error: string): Promise<AnswerOutcome> {
  await finishAgentMessage({ id: run.agentMessageId, status: "failed", error });

  return {
    kind: "failed",
    messageId: run.agentMessageId,
    error,
    usage: run.usage,
  };
}

async function cancel(run: AnswerRun): Promise<AnswerOutcome> {
  await finishAgentMessage({ id: run.agentMessageId, status: "cancelled" });

  return { kind: "cancelled", messageId: run.agentMessageId, usage: run.usage };
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
