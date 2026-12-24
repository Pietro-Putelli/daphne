import { KNOBS } from "@/server/knobs";
import type { LlmProvider } from "@/server/llm";
import { clearPoint, estimateRequest, type ContextLimits } from "./context";
import {
  loadContextEdits,
  saveClear,
  type ContextEdits,
} from "./context-edits";
import type { ConversationId, MessageId } from "./conversations";
import { loadReplayRows, type ReplayExchange } from "./steps";

/** Room was made in the conversation's requests. Sizes are estimates. */
export type ContextEvent = {
  type: "context";
  change: "cleared";
  tokensBefore: number;
  tokensAfter: number;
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
 * If a new question starts with a request that is too big, it marks the oldest
 * tool results as cleared and saves that, so later requests clear them too.
 *
 * The returned `exchanges` still hold the full text. `edits` says which
 * results are cleared, and `renderMessages` replaces those with short notes.
 *
 * In the middle of an answer it clears only once the request is over the whole
 * budget, because clearing makes the model lose its earlier thinking, which it
 * needs to finish that answer. If clearing wouldn't make enough room, it clears
 * nothing and sets `mustAnswer`: the model answers from the results it has.
 */
export async function fitContext({
  conversationId,
  messageId,
  step,
  provider,
  limits,
  onEvent,
}: {
  conversationId: ConversationId;
  messageId: MessageId;
  step: number;
  provider: LlmProvider;
  limits: ContextLimits;
  onEvent?: (event: ContextEvent) => void;
}): Promise<FittedContext> {
  const [exchanges, edits] = await Promise.all([
    loadReplayRows(conversationId, messageId),
    loadContextEdits(conversationId),
  ]);
  const tokensBefore = estimateRequest(exchanges, { edits, provider });
  const unchanged = {
    exchanges,
    edits,
    estimatedTokens: tokensBefore,
    mustAnswer: false,
  };

  // Nothing is cleared on the last step: the model could no longer reopen it.
  if (step === KNOBS.maxToolSteps) {
    return { ...unchanged, mustAnswer: true };
  }

  const isNewQuestion = step === 0;
  if (tokensBefore <= (isNewQuestion ? limits.clearAbove : limits.budget)) {
    return unchanged;
  }

  // A new question always gets to search, even over the budget.
  const withoutRoom = { ...unchanged, mustAnswer: !isNewQuestion };

  const throughToolCallId = clearPoint(exchanges, {
    edits,
    provider,
    keepTokens: limits.keptResults,
  });

  if (throughToolCallId === null) {
    return withoutRoom;
  }

  const newEdits: ContextEdits = {
    clearedThrough: throughToolCallId,
    lastEdit: { messageId, step },
  };
  const tokensAfter = estimateRequest(exchanges, { edits: newEdits, provider });

  const makesRoom =
    tokensAfter <= limits.budget &&
    tokensBefore - tokensAfter >= limits.minClear;
  if (!isNewQuestion && !makesRoom) {
    return withoutRoom;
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
