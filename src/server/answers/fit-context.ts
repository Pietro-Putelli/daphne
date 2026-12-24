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
 * It never clears in the middle of an answer: clearing makes the model lose
 * its earlier thinking, which it needs to finish that answer.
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
  const unchanged = { exchanges, edits, estimatedTokens: tokensBefore };

  if (step > 0 || tokensBefore <= limits.clearAbove) {
    return unchanged;
  }

  const throughToolCallId = clearPoint(exchanges, {
    edits,
    provider,
    keepTokens: limits.keptResults,
  });

  if (throughToolCallId === null) {
    return unchanged;
  }

  const newEdits: ContextEdits = {
    clearedThrough: throughToolCallId,
    lastEdit: { messageId, step },
  };
  const tokensAfter = estimateRequest(exchanges, { edits: newEdits, provider });

  await saveClear({
    conversationId,
    messageId,
    step,
    throughToolCallId,
    tokensBefore,
    tokensAfter,
  });
  onEvent?.({ type: "context", change: "cleared", tokensBefore, tokensAfter });

  return { exchanges, edits: newEdits, estimatedTokens: tokensAfter };
}
