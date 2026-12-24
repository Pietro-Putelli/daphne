import { getDb, parseInteger } from "@/server/db";
import {
  parseMessageId,
  type ConversationId,
  type MessageId,
} from "./conversations";
import { parseToolCallId, type ToolCallId } from "./steps";

// What was changed in a conversation's requests to make room. Each change is
// a saved row that every later request applies, so the same rows always render
// the same messages. The rows it leaves out of a request are never deleted.

export type ContextEdits = {
  /** Results of tool calls up to this one show as notes; null: none do. */
  clearedThrough: ToolCallId | null;
  /** The request the newest edit was made for. */
  lastEdit: { messageId: MessageId; step: number } | null;
};

export type ContextClear = {
  /** The answer and step whose request it was made for. */
  messageId: MessageId;
  step: number;
  throughToolCallId: ToolCallId;
  /** That request's estimated size, before and after. */
  tokensBefore: number;
  tokensAfter: number;
};

/** The edits the conversation's next request applies. */
export async function loadContextEdits(
  conversationId: ConversationId,
): Promise<ContextEdits> {
  const newest = (await loadClears(conversationId)).at(-1);
  if (!newest) return { clearedThrough: null, lastEdit: null };

  return {
    clearedThrough: newest.throughToolCallId,
    lastEdit: { messageId: newest.messageId, step: newest.step },
  };
}

/** Every clear in the conversation, oldest first. The newest one applies. */
export async function loadClears(
  conversationId: ConversationId,
): Promise<ContextClear[]> {
  const rows = await getDb()`
    SELECT message_id, step, through_tool_call_id, tokens_before, tokens_after
    FROM context_clears
    WHERE conversation_id = ${conversationId}
    ORDER BY id
  `;

  return rows.map((row: Record<string, unknown>) => ({
    messageId: parseMessageId(row.message_id),
    step: parseInteger(row.step),
    throughToolCallId: parseToolCallId(row.through_tool_call_id),
    tokensBefore: parseInteger(row.tokens_before),
    tokensAfter: parseInteger(row.tokens_after),
  }));
}

/** Save it before sending the request it was made for. */
export async function saveClear({
  conversationId,
  messageId,
  step,
  throughToolCallId,
  tokensBefore,
  tokensAfter,
}: ContextClear & { conversationId: ConversationId }): Promise<void> {
  await getDb()`
    INSERT INTO context_clears (
      conversation_id, message_id, step, through_tool_call_id,
      tokens_before, tokens_after
    ) VALUES (
      ${conversationId}, ${messageId}, ${step}, ${throughToolCallId},
      ${tokensBefore}, ${tokensAfter}
    )
  `;
}
