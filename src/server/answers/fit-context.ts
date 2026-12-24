import { KNOBS } from "@/server/knobs";
import { LlmError, type LlmClient } from "@/server/llm";
import {
  clearPoint,
  estimateRequest,
  summaryPoint,
  type ContextLimits,
} from "./context";
import {
  loadContextEdits,
  saveClear,
  saveSummary,
  type ContextEdits,
} from "./context-edits";
import type { ConversationId, MessageId } from "./conversations";
import { loadReplayRows, type ReplayExchange } from "./steps";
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
export type FittedContext = {
  exchanges: ReplayExchange[];
  edits: ContextEdits;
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
 * The returned `exchanges` still hold the full text of what was cleared. `edits`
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

  const edits = await loadContextEdits(conversationId);
  const exchanges = await loadReplayRows(conversationId, {
    currentAgentMessageId: messageId,
    afterMessageId: edits.summary?.throughMessageId,
  });
  const loaded: FittedContext = {
    exchanges,
    edits,
    estimatedTokens: estimateRequest(exchanges, {
      edits,
      provider: client.provider,
    }),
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
 * Makes all the room it can without a model call, for a request the provider
 * rejected as too long. The estimate was wrong then, and so are the limits it
 * was held to. So every earlier question goes, with a plain list of them in
 * their place, and this answer keeps only its newest step's results.
 *
 * The changes are saved, so the next `fitContext` returns the smaller request.
 * False when there was nothing left to remove.
 */
export async function shrinkContext({
  conversationId,
  messageId,
  step,
  client,
  onEvent,
}: NextCall): Promise<boolean> {
  const { provider } = client;

  const edits = await loadContextEdits(conversationId);
  const exchanges = await loadReplayRows(conversationId, {
    currentAgentMessageId: messageId,
    afterMessageId: edits.summary?.throughMessageId,
  });
  const earlier = exchanges.filter((exchange) => exchange.answer !== null);
  const running = exchanges.filter((exchange) => exchange.answer === null);

  const newestEarlier = earlier.at(-1);
  const throughToolCallId = clearPoint(running, {
    edits,
    provider,
    keepTokens: 0,
  });
  if (newestEarlier === undefined && throughToolCallId === null) {
    return false;
  }

  if (newestEarlier !== undefined) {
    await saveSummary({
      conversationId,
      messageId,
      step,
      throughMessageId: newestEarlier.messageId,
      text: listQuestions(edits.summary?.text ?? null, earlier),
    });
  }

  const newEdits: ContextEdits = {
    ...(await loadContextEdits(conversationId)),
    clearedThrough: throughToolCallId ?? edits.clearedThrough,
    lastEdit: { messageId, step },
  };
  const tokensBefore = estimateRequest(exchanges, { edits, provider });
  const tokensAfter = estimateRequest(running, { edits: newEdits, provider });

  if (throughToolCallId !== null) {
    await saveClear({
      conversationId,
      messageId,
      step,
      throughToolCallId,
      tokensBefore,
      tokensAfter,
    });
  }
  onEvent?.({ type: "context", change: "shrunk", tokensBefore, tokensAfter });

  return true;
}

/**
 * Clears all but the newest tool results. Null, with nothing saved, when that
 * would free too little or leave the request over `limit`.
 */
async function clearOldResults(
  { conversationId, messageId, step, client, limits, onEvent }: NextCall,
  { context, limit }: { context: FittedContext; limit: number },
): Promise<FittedContext | null> {
  const { exchanges, edits, estimatedTokens: tokensBefore } = context;
  const { provider } = client;

  const throughToolCallId = clearPoint(exchanges, {
    edits,
    provider,
    keepTokens: limits.kept,
  });
  if (throughToolCallId === null) {
    return null;
  }

  const newEdits: ContextEdits = {
    ...edits,
    clearedThrough: throughToolCallId,
    lastEdit: { messageId, step },
  };
  const tokensAfter = estimateRequest(exchanges, { edits: newEdits, provider });

  const freed = tokensBefore - tokensAfter;
  if (tokensAfter > limit || freed < limits.minClear) {
    return null;
  }

  await saveClear({
    conversationId,
    messageId,
    step,
    throughToolCallId,
    tokensBefore,
    tokensAfter,
  });
  onEvent?.({ type: "context", change: "cleared", tokensBefore, tokensAfter });

  return {
    exchanges,
    edits: newEdits,
    estimatedTokens: tokensAfter,
    mustAnswer: false,
  };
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
  const { conversationId, messageId, step, client, limits, onEvent } = call;
  const { provider } = client;

  const throughMessageId = summaryPoint(context.exchanges, {
    edits: context.edits,
    provider,
    keepTokens: limits.kept,
  });
  if (throughMessageId === null) {
    return context;
  }

  // As `loadReplayRows` splits them on every later request.
  const isReplaced = (exchange: ReplayExchange) =>
    exchange.answer !== null && exchange.messageId <= throughMessageId;
  const kept = context.exchanges.filter((exchange) => !isReplaced(exchange));

  onEvent?.({ type: "context", change: "summarizing" });
  const text = await tryWriteSummary(call, {
    earlierSummary: context.edits.summary?.text ?? null,
    exchanges: context.exchanges.filter(isReplaced),
  });
  if (text === null) {
    return context;
  }

  await saveSummary({
    conversationId,
    messageId,
    step,
    throughMessageId,
    text,
  });
  // Read back, so this request shows it exactly as every later one will.
  const edits = await loadContextEdits(conversationId);
  const tokensAfter = estimateRequest(kept, { edits, provider });

  onEvent?.({
    type: "context",
    change: "summarized",
    tokensBefore: context.estimatedTokens,
    tokensAfter,
  });

  return {
    exchanges: kept,
    edits,
    estimatedTokens: tokensAfter,
    mustAnswer: false,
  };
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
