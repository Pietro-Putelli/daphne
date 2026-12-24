import { getDb, parseInteger, parseText } from "@/server/db";
import { parseCitedRefs } from "./citations";
import {
  parseMessageId,
  type ConversationId,
  type MessageId,
} from "./conversations";
import { loadCitedSources, type RefSource } from "./sources";
import {
  loadReplayRows,
  parseToolCallId,
  type ReplayExchange,
  type ToolCallId,
} from "./steps";

// What was changed in a conversation's requests to make room. Each change is
// a saved row that every later request applies, so the same rows always render
// the same messages. The rows it leaves out of a request are never deleted.

/** Everything a request leaves out. Only the conversation's newest applies. */
export type ContextEdit = {
  /** The request it was made for: thinking from before it is not sent. */
  messageId: MessageId;
  step: number;
  /** Results of tool calls up to this one show as notes; null: none do. */
  clearedThrough: ToolCallId | null;
  /** What stands in for the oldest exchanges; null: nothing does. */
  summary: {
    /** The last answer it replaces, always older than `messageId`. */
    throughMessageId: MessageId;
    /** What the model wrote, or a plain list of the questions. */
    text: string;
  } | null;
};

/** What a conversation's next request is made from. */
export type ConversationContext = {
  /** Results in full. Without the exchanges that the summary replaces. */
  exchanges: ReplayExchange[];
  edit: ContextEdit | null;
  /** What the refs in the summary point to. */
  citedSources: RefSource[];
};

/**
 * Loads the succeeded exchanges that no summary replaces, plus the exchange of
 * `currentAgentMessageId` (the run in progress) if given.
 */
export async function loadContext(
  conversationId: ConversationId,
  currentAgentMessageId?: MessageId,
): Promise<ConversationContext> {
  const [row] = await getDb()`
    SELECT * FROM context_edits
    WHERE conversation_id = ${conversationId}
    ORDER BY id DESC
    LIMIT 1
  `;
  const edit = row ? parseContextEdit(row) : null;
  const summary = edit?.summary ?? null;

  const [exchanges, citedSources] = await Promise.all([
    loadReplayRows(conversationId, {
      currentAgentMessageId,
      afterMessageId: summary?.throughMessageId,
    }),
    summary === null
      ? []
      : loadCitedSources({
          conversationId,
          refs: parseCitedRefs(summary.text),
          throughMessageId: summary.throughMessageId,
        }),
  ]);

  return { exchanges, edit, citedSources };
}

/** Every edit in the conversation, oldest first. */
export async function loadContextEdits(
  conversationId: ConversationId,
): Promise<ContextEdit[]> {
  const rows = await getDb()`
    SELECT * FROM context_edits
    WHERE conversation_id = ${conversationId}
    ORDER BY id
  `;

  return rows.map(parseContextEdit);
}

/** Save it before sending the request it was made for. */
export async function saveContextEdit(
  conversationId: ConversationId,
  { messageId, step, clearedThrough, summary }: ContextEdit,
): Promise<void> {
  await getDb()`
    INSERT INTO context_edits (
      conversation_id, message_id, step, cleared_through_tool_call_id,
      summary_through_message_id, summary
    ) VALUES (
      ${conversationId}, ${messageId}, ${step}, ${clearedThrough},
      ${summary?.throughMessageId ?? null}, ${summary?.text ?? null}
    )
  `;
}

function parseContextEdit(row: Record<string, unknown>): ContextEdit {
  return {
    messageId: parseMessageId(row.message_id),
    step: parseInteger(row.step),
    clearedThrough:
      row.cleared_through_tool_call_id === null
        ? null
        : parseToolCallId(row.cleared_through_tool_call_id),
    // The table's check keeps both columns set, or neither.
    summary:
      row.summary === null
        ? null
        : {
            throughMessageId: parseMessageId(row.summary_through_message_id),
            text: parseText(row.summary),
          },
  };
}
