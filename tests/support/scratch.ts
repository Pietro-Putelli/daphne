import path from "node:path";
import {
  countChunksByDocument,
  createDataSource,
  defaultEmbeddingModel,
  deleteChunkPoints,
  findDataSource,
  listLatestRevisions,
  type DataSource,
} from "@/server/documents";
import { getDb } from "@/server/db";

// Scratch data sources for integration tests, named `scratch-it-…` so the
// cleanup can't touch anything else: a row in Postgres and its chunks in
// Qdrant, with no bucket folder.

export const sampleDocs = path.join(import.meta.dir, "../../dev/sample-docs");

/**
 * A new `scratch-it-…` name, for an integration test's data source. `suffix`
 * is lower-case letters only. Remove the data source with
 * `removeScratchDataSource`, in an `afterAll`.
 */
export function scratchItName(suffix: string): string {
  const name = `scratch-it-${crypto.randomUUID().slice(0, 8)}-${suffix}`;
  assertScratch(name);

  return name;
}

/**
 * Creates a `scratch-it-…` data source straight in Postgres, with no bucket
 * folder. Remove it with `removeScratchDataSource`, in an `afterAll`.
 */
export async function createScratchDataSource(
  suffix: string,
): Promise<DataSource> {
  return createDataSource({
    name: scratchItName(suffix),
    embeddingModel: defaultEmbeddingModel,
  });
}

function assertScratch(name: string) {
  if (!/^scratch-it-[0-9a-f]{8}-[a-z]+$/.test(name)) {
    throw new Error(`Refusing to touch non-scratch data source ${name}.`);
  }
}

/**
 * Deletes the scratch data source's chunks and rows, documents' points
 * without a row included, and every conversation over it. Needs no bucket;
 * does nothing when the data source doesn't exist.
 */
export async function removeScratchDataSource(name: string): Promise<void> {
  assertScratch(name);

  const dataSource = await findDataSource(name);
  if (!dataSource) return;

  const documentIds = new Set([
    ...(await countChunksByDocument(dataSource)).keys(),
    ...(await listLatestRevisions(dataSource.id)).map((r) => r.documentId),
  ]);

  for (const documentId of documentIds) {
    await deleteChunkPoints({ dataSource, filter: { documentId } });
  }

  await removeConversationsOver(dataSource);

  const sql = getDb();
  await sql`DELETE FROM documents WHERE data_source_id = ${dataSource.id}`;
  await sql`DELETE FROM data_sources WHERE id = ${dataSource.id}`;
}

/**
 * Conversations hold foreign keys to documents and data sources, so they go
 * first. One that only has `sources` from the data source is deleted too:
 * when a scope test fails, that is what the leak leaves behind.
 */
async function removeConversationsOver(dataSource: DataSource): Promise<void> {
  await getDb().begin(async (tx) => {
    const rows = await tx`
      SELECT id FROM conversations
      WHERE ${dataSource.id}::bigint = ANY(data_source_ids)
        OR id IN (
          SELECT conversation_id FROM sources
          WHERE data_source_id = ${dataSource.id}
        )
    `;
    const ids = rows.map((row: { id: unknown }) => Number(row.id));
    if (ids.length === 0) return;

    const messages = tx`
      SELECT id FROM messages WHERE conversation_id = ANY(${ids}::bigint[])
    `;
    await tx`DELETE FROM message_citations WHERE message_id IN (${messages})`;
    await tx`DELETE FROM context_summaries WHERE conversation_id = ANY(${ids}::bigint[])`;
    await tx`DELETE FROM context_clears WHERE conversation_id = ANY(${ids}::bigint[])`;
    await tx`DELETE FROM sources WHERE conversation_id = ANY(${ids}::bigint[])`;
    await tx`DELETE FROM tool_calls WHERE message_id IN (${messages})`;
    await tx`DELETE FROM message_steps WHERE message_id IN (${messages})`;
    await tx`DELETE FROM messages WHERE conversation_id = ANY(${ids}::bigint[])`;
    await tx`DELETE FROM conversations WHERE id = ANY(${ids}::bigint[])`;
  });
}
