import { getDb } from "../db";
import { parseDataSourceId, type DataSourceId } from "./data-sources";
import {
  isRowId,
  parseDate,
  parseInteger,
  parseText,
  parseTextArray,
  rowIdNumber,
} from "./rows";

// Each row of the `documents` table is one revision of a document. A document
// is identified by (dataSourceId, documentId) and has at most one `latest`
// revision; older ones are `superseded` and never change again, because
// citations point at a revision's id.

/** The `documents.id` of one revision: what a citation stores. */
export type DocumentRevisionId = number & {
  readonly __brand: "DocumentRevisionId";
};

export type DocumentRevisionStatus = "latest" | "superseded";

export type DocumentRevision = {
  id: DocumentRevisionId;
  dataSourceId: DataSourceId;
  /** The file's path inside the data source. */
  documentId: string;
  title: string;
  mimeType: string;
  /** `[documentId, nearest folder, ..., data source name]`. */
  parents: string[];
  tags: string[];
  sourceUpdatedAt: Date;
  contentHash: string;
  metadataHash: string;
  s3Etag: string;
  textSize: number;
  chunkCount: number;
  status: DocumentRevisionStatus;
  createdAt: Date;
};

export type NewDocumentRevision = Omit<
  DocumentRevision,
  "id" | "status" | "createdAt"
>;

/**
 * Makes `revision` the document's latest revision: in one transaction, marks
 * the current latest revision `superseded` (if there is one) and inserts the
 * new one as `latest`.
 *
 * Call it only after the revision's chunks are in Qdrant, so Postgres never
 * points at vectors that do not exist yet.
 *
 * If two calls for the same document run at once, the second waits for the
 * first, then fails on the `documents_one_latest` unique index rather than
 * leaving two latest revisions. Re-running the caller (ingest) resolves it.
 * Throws as well if `parents[0]` is not the document's id.
 */
export async function recordRevision(
  revision: NewDocumentRevision,
): Promise<DocumentRevision> {
  return getDb().begin(async (tx) => {
    await tx`
      UPDATE documents SET status = 'superseded'
      WHERE data_source_id = ${revision.dataSourceId}
        AND document_id = ${revision.documentId}
        AND status = 'latest'
    `;
    const [row] = await tx`
      INSERT INTO documents (
        data_source_id, document_id, title, mime_type, parents, tags,
        source_updated_at, content_hash, metadata_hash, s3_etag,
        text_size, chunk_count, status
      ) VALUES (
        ${revision.dataSourceId}, ${revision.documentId}, ${revision.title},
        ${revision.mimeType}, ${revision.parents}::text[], ${revision.tags}::text[],
        ${revision.sourceUpdatedAt}, ${revision.contentHash},
        ${revision.metadataHash}, ${revision.s3Etag},
        ${revision.textSize}, ${revision.chunkCount}, 'latest'
      )
      RETURNING *
    `;
    return parseDocumentRevision(row);
  });
}

export async function findLatestRevision({
  dataSourceId,
  documentId,
}: {
  dataSourceId: DataSourceId;
  documentId: string;
}): Promise<DocumentRevision | null> {
  const [row] = await getDb()`
    SELECT * FROM documents
    WHERE data_source_id = ${dataSourceId}
      AND document_id = ${documentId}
      AND status = 'latest'
  `;
  return row ? parseDocumentRevision(row) : null;
}

/** Every document's latest revision in the data source, by document id. */
export async function listLatestRevisions(
  dataSourceId: DataSourceId,
): Promise<DocumentRevision[]> {
  const rows = await getDb()`
    SELECT * FROM documents
    WHERE data_source_id = ${dataSourceId} AND status = 'latest'
    ORDER BY document_id
  `;
  return rows.map(parseDocumentRevision);
}

function isDocumentRevisionId(value: number): value is DocumentRevisionId {
  return isRowId(value);
}

function parseDocumentRevisionId(value: unknown): DocumentRevisionId {
  const id = rowIdNumber(value);
  if (!isDocumentRevisionId(id)) {
    throw new Error(`Expected a document revision id, got ${String(value)}.`);
  }
  return id;
}

function parseDocumentRevision(row: Record<string, unknown>): DocumentRevision {
  return {
    id: parseDocumentRevisionId(row.id),
    dataSourceId: parseDataSourceId(row.data_source_id),
    documentId: parseText(row.document_id),
    title: parseText(row.title),
    mimeType: parseText(row.mime_type),
    parents: parseTextArray(row.parents),
    tags: parseTextArray(row.tags),
    sourceUpdatedAt: parseDate(row.source_updated_at),
    contentHash: parseText(row.content_hash),
    metadataHash: parseText(row.metadata_hash),
    s3Etag: parseText(row.s3_etag),
    textSize: parseInteger(row.text_size),
    chunkCount: parseInteger(row.chunk_count),
    status: parseStatus(row.status),
    createdAt: parseDate(row.created_at),
  };
}

function parseStatus(value: unknown): DocumentRevisionStatus {
  if (value === "latest" || value === "superseded") return value;
  throw new Error(`Unknown document revision status ${String(value)}.`);
}
