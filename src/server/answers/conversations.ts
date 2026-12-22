import { getDb, isRowId, parseDate, parseText, rowIdNumber } from "@/server/db";
import {
  listDataSources,
  parseDataSourceId,
  type DataSource,
  type DataSourceId,
} from "@/server/documents";
import { resolveCitations } from "./sources";

// Conversations and their messages. A conversation's data sources are fixed
// when it is created: every tool call of every answer in it reads only those.
// Each question and its agent message are inserted together, and the agent
// message is finished exactly once.

/** The `conversations.id` of a conversation. Never shown outside the server. */
export type ConversationId = number & { readonly __brand: "ConversationId" };

/** The `messages.id` of a question or an answer. */
export type MessageId = number & { readonly __brand: "MessageId" };

export type Conversation = {
  id: ConversationId;
  /** The public id, used by the CLI. */
  uid: string;
  /** The data sources every answer in the conversation may read. */
  dataSourceIds: DataSourceId[];
  createdAt: Date;
};

/**
 * Throws if `dataSourceIds` is empty. The ids are not checked against
 * `data_sources` (an array has no foreign key): pass ids just read from there.
 */
export async function createConversation(
  dataSourceIds: DataSourceId[],
): Promise<Conversation> {
  const [row] = await getDb()`
    INSERT INTO conversations (uid, data_source_ids)
    VALUES (${crypto.randomUUID()}, ${dataSourceIds}::bigint[])
    RETURNING *
  `;
  return parseConversation(row);
}

export async function findConversation(
  uid: string,
): Promise<Conversation | null> {
  const [row] = await getDb()`SELECT * FROM conversations WHERE uid = ${uid}`;
  return row ? parseConversation(row) : null;
}

/**
 * The conversation's data sources that still exist, sorted by name: the
 * scope every tool call of its answers gets.
 */
export async function loadConversationScope(
  conversation: Conversation,
): Promise<DataSource[]> {
  const ids = new Set<number>(conversation.dataSourceIds);
  const dataSources = await listDataSources();
  return dataSources.filter((dataSource) => ids.has(dataSource.id));
}

/**
 * Saves the question and an agent message with status `created`, in one
 * transaction, so a question never exists without its answer's row.
 *
 * The agent message is only finished by `finishAgentMessage`. Until then
 * replay leaves the exchange out, except for the run that owns it.
 */
export async function startExchange({
  conversationId,
  question,
}: {
  conversationId: ConversationId;
  question: string;
}): Promise<{ userMessageId: MessageId; agentMessageId: MessageId }> {
  return getDb().begin(async (tx) => {
    const [user] = await tx`
      INSERT INTO messages (conversation_id, role, content)
      VALUES (${conversationId}, 'user', ${question})
      RETURNING id
    `;
    const [agent] = await tx`
      INSERT INTO messages (conversation_id, role, status)
      VALUES (${conversationId}, 'agent', 'created')
      RETURNING id
    `;

    return {
      userMessageId: parseMessageId(user.id),
      agentMessageId: parseMessageId(agent.id),
    };
  });
}

/**
 * Finishes an agent message that is still `created`. Returns false when it
 * was already finished, so a late cancel can't overwrite a success. A
 * succeeded answer's `citedRefs` are saved in the same transaction, so an
 * answer is never succeeded without its citations.
 *
 * `error` is shown to the user: it must never hold internal details.
 */
export async function finishAgentMessage({
  id,
  status,
  content,
  error,
  citedRefs = [],
}: {
  id: MessageId;
  status: "succeeded" | "failed" | "cancelled";
  content?: string;
  error?: string;
  citedRefs?: string[];
}): Promise<boolean> {
  return getDb().begin(async (tx) => {
    const [row] = await tx`
      UPDATE messages SET
        status = ${status},
        content = ${content ?? null},
        error = ${error ?? null},
        finished_at = now()
      WHERE id = ${id} AND role = 'agent' AND status = 'created'
      RETURNING conversation_id
    `;
    if (!row) return false;

    if (status === "succeeded") {
      await resolveCitations(tx, {
        conversationId: parseConversationId(row.conversation_id),
        messageId: id,
        refs: citedRefs,
      });
    }
    return true;
  });
}

function parseConversation(row: Record<string, unknown>): Conversation {
  return {
    id: parseConversationId(row.id),
    uid: parseText(row.uid),
    dataSourceIds: parseDataSourceIds(row.data_source_ids),
    createdAt: parseDate(row.created_at),
  };
}

function parseDataSourceIds(value: unknown): DataSourceId[] {
  if (!Array.isArray(value)) {
    throw new Error("Expected an array of data source ids.");
  }
  return value.map(parseDataSourceId);
}

function isConversationId(value: number): value is ConversationId {
  return isRowId(value);
}

function parseConversationId(value: unknown): ConversationId {
  const id = rowIdNumber(value);
  if (!isConversationId(id)) {
    throw new Error(`Expected a conversation id, got ${String(value)}.`);
  }
  return id;
}

function isMessageId(value: number): value is MessageId {
  return isRowId(value);
}

export function parseMessageId(value: unknown): MessageId {
  const id = rowIdNumber(value);
  if (!isMessageId(id)) {
    throw new Error(`Expected a message id, got ${String(value)}.`);
  }
  return id;
}
