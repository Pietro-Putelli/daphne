import {
  getDb,
  parseDate,
  parseInteger,
  parseText,
  parseTextArray,
} from "@/server/db";
import {
  parseDataSourceId,
  parseDocumentRevisionId,
  type DataSourceId,
  type DocumentRevisionId,
} from "@/server/documents";
import {
  parseMessageId,
  type ConversationId,
  type MessageId,
} from "./conversations";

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

/** A ref and the document it points to, without its text. */
export type RefSource = {
  ref: string;
  /** `<data source>/<path>`, as in the block's tag. */
  id: string;
  title: string;
};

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
 * from an earlier succeeded answer, even one that a summary now replaces. A
 * ref from a failed or cancelled answer, an invented ref or a malformed one is
 * saved with no source: the gaps the evaluations count.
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
        AND ${modelCouldSee(messageId)}
    )
    FROM unnest(${refs}::text[]) WITH ORDINALITY AS cited(ref, position)
  `;
}

/**
 * Keeps the sources the model could have seen while writing the answer
 * `messageId`: that answer's own, and those of succeeded answers, even ones
 * that a summary now replaces. For a query that joins each source to the
 * `messages` row of its tool call. Null: no answer is being written.
 */
function modelCouldSee(messageId: MessageId | null) {
  return getDb()`
    (messages.id = ${messageId}::bigint OR messages.status = 'succeeded')
  `;
}

/** A passage as the model first saw it, with what its opening tag shows. */
export type StoredSource = {
  dataSourceId: DataSourceId;
  documentId: string;
  title: string;
  /** Exactly the text between the block's `<document …>` and `</document>`. */
  text: string;
  /** From the revision the text was read from, not the latest one. */
  sourceUpdatedAt: Date;
  tags: string[];
};

/**
 * What `ref` points to, for the answer `messageId`, or null when the model
 * can't have seen it: the same rule that links a citation to its source.
 */
export async function findSource({
  conversationId,
  messageId,
  ref,
}: {
  conversationId: ConversationId;
  messageId: MessageId | null;
  ref: string;
}): Promise<StoredSource | null> {
  const [row] = await getDb()`
    SELECT sources.data_source_id, sources.document_id, sources.title,
      sources.text, documents.source_updated_at, documents.tags
    FROM sources
    JOIN documents ON documents.id = sources.revision_id
    JOIN tool_calls ON tool_calls.id = sources.tool_call_id
    JOIN messages ON messages.id = tool_calls.message_id
    WHERE sources.conversation_id = ${conversationId}
      AND sources.ref = ${ref}
      AND ${modelCouldSee(messageId)}
  `;
  if (!row) return null;

  return {
    dataSourceId: parseDataSourceId(row.data_source_id),
    documentId: parseText(row.document_id),
    title: parseText(row.title),
    text: parseText(row.text),
    sourceUpdatedAt: parseDate(row.source_updated_at),
    tags: parseTextArray(row.tags),
  };
}

/**
 * What each of `refs` points to, in the same order, by the rule that links an
 * answer's citations to their sources. A ref nothing backs is left out.
 *
 * Only sources of answers up to `throughMessageId` count. Otherwise a ref the
 * model invented could match a source found later, and change a summary that
 * earlier requests already sent.
 */
export async function loadCitedSources({
  conversationId,
  refs,
  throughMessageId,
}: {
  conversationId: ConversationId;
  refs: string[];
  throughMessageId: MessageId;
}): Promise<RefSource[]> {
  if (refs.length === 0) {
    return [];
  }

  const rows = await getDb()`
    SELECT cited.ref, data_sources.name AS data_source, sources.document_id,
      sources.title
    FROM unnest(${refs}::text[]) WITH ORDINALITY AS cited(ref, position)
    JOIN sources ON sources.ref = cited.ref
      AND sources.conversation_id = ${conversationId}
    JOIN data_sources ON data_sources.id = sources.data_source_id
    JOIN tool_calls ON tool_calls.id = sources.tool_call_id
    JOIN messages ON messages.id = tool_calls.message_id
    WHERE messages.id <= ${throughMessageId}
      AND ${modelCouldSee(null)}
    ORDER BY cited.position
  `;

  return rows.map((row: Record<string, unknown>) => ({
    ref: parseText(row.ref),
    id: `${parseText(row.data_source)}/${parseText(row.document_id)}`,
    title: parseText(row.title),
  }));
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
    source: citedSource(row),
  }));
}

/** A citation's source from a row of the queries above; null if it has none. */
function citedSource(row: Record<string, unknown>): Citation["source"] {
  if (row.revision_id === null) return null;

  return {
    // The same `<data source>/<path>` id the tools show.
    id: `${parseText(row.data_source)}/${parseText(row.document_id)}`,
    title: parseText(row.title),
    revisionId: parseDocumentRevisionId(row.revision_id),
  };
}

/**
 * `[1] Database failover · ops/runbooks/failover.md · revision 42`, or for a
 * ref nothing backs, `[2] k9z · no source: the model invented this ref`.
 */
export function citationLine(
  number: number,
  { ref, source }: Citation,
): string {
  return source
    ? `[${number}] ${source.title} · ${source.id} · revision ${source.revisionId}`
    : `[${number}] ${ref} · no source: the model invented this ref`;
}

/** A succeeded answer's citations, each with the text its source holds. */
export type CitedAnswer = {
  messageId: MessageId;
  question: string;
  citations: (Citation & { text: string | null })[];
};

/**
 * Every succeeded answer in the conversation, in order, with its question
 * and its citations: what a person checks a citation against.
 */
export async function loadCitedAnswers(
  conversationId: ConversationId,
): Promise<CitedAnswer[]> {
  const rows = await getDb()`
    SELECT answer.id AS message_id,
      (
        SELECT question.content FROM messages question
        WHERE question.conversation_id = answer.conversation_id
          AND question.role = 'user' AND question.id < answer.id
        ORDER BY question.id DESC LIMIT 1
      ) AS question,
      message_citations.ref, data_sources.name AS data_source,
      sources.document_id, sources.title, sources.revision_id, sources.text
    FROM messages answer
    LEFT JOIN message_citations ON message_citations.message_id = answer.id
    LEFT JOIN sources ON sources.id = message_citations.source_id
    LEFT JOIN data_sources ON data_sources.id = sources.data_source_id
    WHERE answer.conversation_id = ${conversationId}
      AND answer.role = 'agent' AND answer.status = 'succeeded'
    ORDER BY answer.id, message_citations.position
  `;

  const answers = new Map<number, CitedAnswer>();
  for (const row of rows) {
    const messageId = parseMessageId(row.message_id);
    let answer = answers.get(messageId);
    if (!answer) {
      answer = { messageId, question: parseText(row.question), citations: [] };
      answers.set(messageId, answer);
    }
    if (row.ref === null) continue;

    answer.citations.push({
      ref: parseText(row.ref),
      source: citedSource(row),
      text: row.text === null ? null : parseText(row.text),
    });
  }
  return [...answers.values()];
}
