import { getDb, parseInteger, parseText } from "@/server/db";
import { parseCitedRefs } from "./citations";
import { refLine } from "./context";
import {
  parseMessageId,
  type ConversationId,
  type MessageId,
} from "./conversations";
import { loadCitedSources } from "./sources";
import { parseToolCallId, type ToolCallId } from "./steps";

// What was changed in a conversation's requests to make room. Each change is
// a saved row that every later request applies, so the same rows always render
// the same messages. The rows it leaves out of a request are never deleted.

export type ContextEdits = {
  /** Results of tool calls up to this one show as notes; null: none do. */
  clearedThrough: ToolCallId | null;
  /** What stands in for the oldest exchanges; null: nothing does. */
  summary: {
    /** The last answer it replaces: replay starts after it. */
    throughMessageId: MessageId;
    text: string;
    /** One line per ref that `text` cites; null: it cites none. Not saved. */
    passages: string | null;
  } | null;
  /** The request the newest edit was made for: older thinking is not sent. */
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

export type ContextSummary = {
  /** When: the answer and step whose request it was made for. */
  messageId: MessageId;
  step: number;
  /** What: the last answer it replaces, always older than `messageId`. */
  throughMessageId: MessageId;
  /** What the model wrote, or a plain list of the questions. */
  text: string;
};

/** The edits the conversation's next request applies. */
export async function loadContextEdits(
  conversationId: ConversationId,
): Promise<ContextEdits> {
  const [clears, summaries] = await Promise.all([
    loadClears(conversationId),
    loadSummaries(conversationId),
  ]);
  const clear = clears.at(-1);
  const summary = summaries.at(-1);

  const lastEdit = [clear, summary]
    .filter((edit) => edit !== undefined)
    .toSorted((a, b) => a.messageId - b.messageId || a.step - b.step)
    .at(-1);

  return {
    clearedThrough: clear?.throughToolCallId ?? null,
    summary: summary
      ? {
          throughMessageId: summary.throughMessageId,
          text: summary.text,
          passages: await citedPassages(conversationId, summary),
        }
      : null,
    lastEdit: lastEdit
      ? { messageId: lastEdit.messageId, step: lastEdit.step }
      : null,
  };
}

/** The refs a summary cites, one line each; null: it cites none. */
async function citedPassages(
  conversationId: ConversationId,
  { text, throughMessageId }: ContextSummary,
): Promise<string | null> {
  const sources = await loadCitedSources({
    conversationId,
    refs: parseCitedRefs(text),
    throughMessageId,
  });

  return sources.length === 0 ? null : sources.map(refLine).join("\n");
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

/** Every summary in the conversation, oldest first. The newest one applies. */
export async function loadSummaries(
  conversationId: ConversationId,
): Promise<ContextSummary[]> {
  const rows = await getDb()`
    SELECT message_id, step, through_message_id, text
    FROM context_summaries
    WHERE conversation_id = ${conversationId}
    ORDER BY id
  `;

  return rows.map((row: Record<string, unknown>) => ({
    messageId: parseMessageId(row.message_id),
    step: parseInteger(row.step),
    throughMessageId: parseMessageId(row.through_message_id),
    text: parseText(row.text),
  }));
}

/** Save it before sending the request it was made for. */
export async function saveSummary({
  conversationId,
  messageId,
  step,
  throughMessageId,
  text,
}: ContextSummary & { conversationId: ConversationId }): Promise<void> {
  await getDb()`
    INSERT INTO context_summaries (
      conversation_id, message_id, step, through_message_id, text
    ) VALUES (
      ${conversationId}, ${messageId}, ${step}, ${throughMessageId},
      ${text}
    )
  `;
}
