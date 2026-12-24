import { KNOBS } from "@/server/knobs";
import { LlmError, type LlmClient } from "@/server/llm";
import {
  clearPoint,
  estimateRequest,
  summaryPoint,
  type ContextLimits,
} from "./context";
import {
  loadContext,
  saveContextEdit,
  type ContextEdit,
  type ConversationContext,
} from "./context-edits";
import type { ConversationId, MessageId } from "./conversations";
import type { ReplayExchange } from "./steps";
import { listQuestions, writeSummary } from "./summary";

/** Room is made in the conversation's requests. Sizes are estimates. */
export type ContextEvent =
  // Writing a summary can take half a minute, so its start is an event too.
  | { type: "context"; change: "summarizing" }
  | {
      type: "context";
      change: "cleared" | "summarized" | "shrunk";
      tokensBefore: number;
      tokensAfter: number;
    };

/** The next model call, and what it takes to make room for it. */
export type NextCall = {
  conversationId: ConversationId;
  messageId: MessageId;
  step: number;
  /** The model that answers. It also writes the summaries. */
  client: LlmClient;
  limits: ContextLimits;
  signal?: AbortSignal;
  onEvent?: (event: ContextEvent) => void;
};

/** What the next request holds: `renderMessages` turns it into messages. */
export type FittedContext = ConversationContext & {
  estimatedTokens: number;
  /** The model must answer now, without calling more tools. */
  mustAnswer: boolean;
};

/**
 * Decides what the next model call sends. Runs before every call.
 *
 * A request that is too big gets its oldest tool results cleared, if that
 * frees enough. If it doesn't, what happens depends on when:
 * - A new question gets the oldest questions replaced with a summary.
 * - In the middle of an answer, nothing changes and `mustAnswer` is set: the
 *   model answers from the results it has.
 *
 * A clear or a summary is saved, so later requests apply it too.
 *
 * The returned `exchanges` still hold the full text of what was cleared. `edit`
 * says which results that is, and `renderMessages` replaces those with short
 * notes. The summarized exchanges are not in `exchanges`.
 *
 * In the middle of an answer, "too big" means over the whole budget, because
 * clearing makes the model lose its earlier thinking, which it needs to finish
 * that answer. A new question has less to lose and needs room to search, so it
 * makes room sooner.
 */
export async function fitContext(call: NextCall): Promise<FittedContext> {
  const { conversationId, messageId, step, client, limits } = call;

  const context = await loadContext(conversationId, messageId);
  const loaded: FittedContext = {
    ...context,
    estimatedTokens: estimateRequest(context, client.provider),
    mustAnswer: false,
  };

  // Nothing is cleared on the last step: the model could no longer reopen it.
  if (step === KNOBS.maxToolSteps) {
    return { ...loaded, mustAnswer: true };
  }

  const isNewQuestion = step === 0;
  const limit = isNewQuestion ? limits.clearAbove : limits.budget;
  if (loaded.estimatedTokens <= limit) {
    return loaded;
  }

  const cleared = await clearOldResults(call, { context: loaded, limit });
  if (cleared !== null) {
    return cleared;
  }

  // A new question always gets to search, even over the budget.
  return isNewQuestion
    ? summarizeOldestQuestions(call, loaded)
    : { ...loaded, mustAnswer: true };
}

/**
 * The last resort, for a request the provider rejected as too long: makes all
 * the room it can without a model call. The usual limits did not prevent that,
 * so they are not used here.
 *
 * - Every earlier question goes, together with its answer, tool calls and
 *   results. Only a plain list of what was asked stands in for them, after the
 *   earlier summary if there is one.
 * - The answer being written stays, but only its newest step's results stay in
 *   full. The older ones become short notes.
 *
 * It should almost never run: the budgets are far below what the models
 * accept. It takes one step with a huge amount of results, or a budget set too
 * high for its model. Without it, a conversation that got too long could fail
 * on every new question.
 *
 * The smaller request is not returned. The change is saved as an edit, which
 * the next `fitContext` loads, for the retry and for every later question. The
 * full text stays in the database, but the model no longer sees it.
 *
 * Returns false, with nothing saved, when there was nothing left to remove.
 */
export async function shrinkContext(call: NextCall): Promise<boolean> {
  const { conversationId, messageId, step, client } = call;
  const { provider } = client;

  const context = await loadContext(conversationId, messageId);
  const { exchanges, edit } = context;
  const earlier = exchanges.filter((exchange) => exchange.answer !== null);
  const running = exchanges.filter((exchange) => exchange.answer === null);

  const newestEarlier = earlier.at(-1);
  const throughToolCallId = clearPoint(
    { ...context, exchanges: running },
    { provider, keepTokens: 0 },
  );
  if (newestEarlier === undefined && throughToolCallId === null) {
    return false;
  }

  const earlierSummary = edit?.summary ?? null;
  const summary = newestEarlier
    ? {
        throughMessageId: newestEarlier.messageId,
        text: listQuestions(earlierSummary?.text ?? null, earlier),
      }
    : earlierSummary;

  await applyEdit(call, {
    change: "shrunk",
    tokensBefore: estimateRequest(context, provider),
    edit: {
      messageId,
      step,
      clearedThrough: throughToolCallId ?? edit?.clearedThrough ?? null,
      summary,
    },
  });
  return true;
}

/**
 * Saves `edit`, then reads the context back, so this request shows it exactly
 * as every later one will.
 */
async function applyEdit(
  { conversationId, messageId, client, onEvent }: NextCall,
  {
    change,
    tokensBefore,
    edit,
  }: {
    change: "cleared" | "summarized" | "shrunk";
    tokensBefore: number;
    edit: ContextEdit;
  },
): Promise<FittedContext> {
  await saveContextEdit(conversationId, edit);

  const context = await loadContext(conversationId, messageId);
  const tokensAfter = estimateRequest(context, client.provider);
  onEvent?.({ type: "context", change, tokensBefore, tokensAfter });

  return { ...context, estimatedTokens: tokensAfter, mustAnswer: false };
}

/**
 * Clears all but the newest tool results. Null, with nothing saved, when that
 * would free too little or leave the request over `limit`.
 */
async function clearOldResults(
  call: NextCall,
  { context, limit }: { context: FittedContext; limit: number },
): Promise<FittedContext | null> {
  const { messageId, step, client, limits } = call;
  const { provider } = client;

  const throughToolCallId = clearPoint(context, {
    provider,
    keepTokens: limits.kept,
  });
  if (throughToolCallId === null) {
    return null;
  }

  const edit: ContextEdit = {
    messageId,
    step,
    clearedThrough: throughToolCallId,
    summary: context.edit?.summary ?? null,
  };
  const tokensBefore = context.estimatedTokens;
  const tokensAfter = estimateRequest({ ...context, edit }, provider);

  const freed = tokensBefore - tokensAfter;
  if (tokensAfter > limit || freed < limits.minClear) {
    return null;
  }

  return applyEdit(call, { change: "cleared", tokensBefore, edit });
}

/**
 * Replaces all but the newest exchanges with a summary, which also takes in
 * the earlier summary. Returns `context` as it is when there is nothing to
 * replace or when no summary could be written.
 */
async function summarizeOldestQuestions(
  call: NextCall,
  context: FittedContext,
): Promise<FittedContext> {
  const { messageId, step, client, limits, onEvent } = call;

  const throughMessageId = summaryPoint(context, {
    provider: client.provider,
    keepTokens: limits.kept,
  });
  if (throughMessageId === null) {
    return context;
  }

  onEvent?.({ type: "context", change: "summarizing" });
  const text = await tryWriteSummary(call, {
    earlierSummary: context.edit?.summary?.text ?? null,
    exchanges: context.exchanges.filter(
      (exchange) => exchange.messageId <= throughMessageId,
    ),
  });
  if (text === null) {
    return context;
  }

  return applyEdit(call, {
    change: "summarized",
    tokensBefore: context.estimatedTokens,
    edit: {
      messageId,
      step,
      clearedThrough: context.edit?.clearedThrough ?? null,
      summary: { throughMessageId, text },
    },
  });
}

/**
 * Null, with the reason logged, when the model gives no usable summary. The
 * question is answered all the same, because the budget is far below what the
 * model can read, and the next question that starts too big tries again. An
 * abort still throws.
 */
async function tryWriteSummary(
  { messageId, client, signal }: NextCall,
  replaced: { earlierSummary: string | null; exchanges: ReplayExchange[] },
): Promise<string | null> {
  try {
    return await writeSummary({ client, signal, ...replaced });
  } catch (error) {
    if (signal?.aborted || !(error instanceof LlmError)) {
      throw error;
    }

    console.error(
      `Answer ${messageId}: no summary written (${error.kind}):`,
      error,
    );
    return null;
  }
}
