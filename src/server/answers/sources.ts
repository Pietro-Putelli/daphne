import { getDb, parseInteger, parseText } from "@/server/db";
import {
  parseDocumentRevisionId,
  type DocumentRevisionId,
} from "@/server/documents";
import type { ConversationId, MessageId } from "./conversations";

// What citation refs point to: the `sources` saved with each tool result,
// and the refs each answer cites.

/**
 * Refs already handed out in the conversation: the sum of `refs_allocated`
 * over all its tool calls, whatever their answer's status. The next call's
 * refs start here, so no ref is ever given twice in a conversation.
 */
export async function allocatedRefCount(
  conversationId: ConversationId,
): Promise<number> {
  const [row] = await getDb()`
    SELECT COALESCE(SUM(tool_calls.refs_allocated), 0)::integer AS count
    FROM tool_calls
    JOIN messages ON messages.id = tool_calls.message_id
    WHERE messages.conversation_id = ${conversationId}
  `;
  return parseInteger(row.count);
}

/** A ref an answer cites, and what it points to. */
export type Citation = {
  ref: string;
  /** `id` is `<data source>/<path>`. Null: nothing the model saw backs it. */
  source: {
    id: string;
    title: string;
    revisionId: DocumentRevisionId;
  } | null;
};

/**
 * Saves the refs an answer cites, in order, each linked to its source when
 * the model could have seen it: a source from this answer's tool calls or
 * from an earlier succeeded answer, the ones replay sends back. A ref from a
 * failed or cancelled answer, an invented ref or a malformed one is saved
 * with no source: the gaps the evaluations count.
 *
 * Runs inside the transaction that marks the answer succeeded.
 */
export async function resolveCitations(
  tx: Bun.SQL,
  {
    conversationId,
    messageId,
    refs,
  }: { conversationId: ConversationId; messageId: MessageId; refs: string[] },
): Promise<void> {
  if (refs.length === 0) return;

  await tx`
    INSERT INTO message_citations (message_id, position, ref, source_id)
    SELECT ${messageId}, cited.position - 1, cited.ref, (
      SELECT sources.id
      FROM sources
      JOIN tool_calls ON tool_calls.id = sources.tool_call_id
      JOIN messages ON messages.id = tool_calls.message_id
      WHERE sources.conversation_id = ${conversationId}
        AND sources.ref = cited.ref
        AND (messages.id = ${messageId} OR messages.status = 'succeeded')
    )
    FROM unnest(${refs}::text[]) WITH ORDINALITY AS cited(ref, position)
  `;
}

/** The refs an answer cites, in the order it first cites them. */
export async function loadCitations(messageId: MessageId): Promise<Citation[]> {
  const rows = await getDb()`
    SELECT message_citations.ref, data_sources.name AS data_source,
      sources.document_id, sources.title, sources.revision_id
    FROM message_citations
    LEFT JOIN sources ON sources.id = message_citations.source_id
    LEFT JOIN data_sources ON data_sources.id = sources.data_source_id
    WHERE message_citations.message_id = ${messageId}
    ORDER BY message_citations.position
  `;

  return rows.map((row: Record<string, unknown>) => ({
    ref: parseText(row.ref),
    source:
      row.revision_id === null
        ? null
        : {
            id: `${parseText(row.data_source)}/${parseText(row.document_id)}`,
            title: parseText(row.title),
            revisionId: parseDocumentRevisionId(row.revision_id),
          },
  }));
}
