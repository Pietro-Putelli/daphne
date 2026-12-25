import { parseDataSourceId, type DataSourceId } from "./data-sources";
import {
  getDb,
  isRowId,
  parseDate,
  parseInteger,
  parseText,
  parseTextArray,
  rowIdNumber,
} from "../db";

// Each row of the `documents` table is one revision of a document. A document
// is identified by (dataSourceId, documentId) and has at most one `latest`
// revision; older ones are `superseded`, and the last one of a document that
// left the source is `deleted`. Neither changes again, because citations
// point at a revision's id.

/** The `documents.id` of one revision: what a citation stores. */
export type DocumentRevisionId = number & {
  readonly __brand: "DocumentRevisionId";
};

export type DocumentRevisionStatus = "latest" | "superseded" | "deleted";

export type DocumentRevision = {
  id: DocumentRevisionId;
  dataSourceId: DataSourceId;
  /** The file's path inside the data source. */
  documentId: string;
  title: string;
  mimeType: string;
  /** `[documentId, nearest folder, ..., data source name]`: see `documentParents`. */
  parents: string[];
  tags: string[];
  sourceUpdatedAt: Date;
  contentHash: string;
  metadataHash: string;
  s3Etag: string;
  textSize: number;
  /**
   * Qdrant points written for this revision (copied when only metadata
   * changed). `reconcile` compares it with Qdrant to find lost points.
   */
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

/**
 * The latest revision of each listed document, in one query. Documents with
 * no latest revision (deleted, or never recorded) are simply absent.
 */
export async function findLatestRevisions(
  documents: { dataSourceId: DataSourceId; documentId: string }[],
): Promise<DocumentRevision[]> {
  if (documents.length === 0) return [];

  const rows = await getDb()`
    SELECT d.* FROM documents d
    JOIN unnest(
      ${documents.map((document) => document.dataSourceId)}::bigint[],
      ${documents.map((document) => document.documentId)}::text[]
    ) AS wanted(data_source_id, document_id)
      ON d.data_source_id = wanted.data_source_id
     AND d.document_id = wanted.document_id
    WHERE d.status = 'latest'
  `;
  return rows.map(parseDocumentRevision);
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

/**
 * Marks the document's latest revision `deleted`, keeping the row so
 * citations of it still resolve. Returns null when the document has no latest
 * revision, which makes a repeated delete a no-op.
 *
 * Call it only after the document's chunks are gone from Qdrant, so Postgres
 * never forgets a document whose chunks search can still return.
 */
export async function markDeleted({
  dataSourceId,
  documentId,
}: {
  dataSourceId: DataSourceId;
  documentId: string;
}): Promise<DocumentRevision | null> {
  const [row] = await getDb()`
    UPDATE documents SET status = 'deleted'
    WHERE data_source_id = ${dataSourceId}
      AND document_id = ${documentId}
      AND status = 'latest'
    RETURNING *
  `;
  return row ? parseDocumentRevision(row) : null;
}

/**
 * Whether `documentId` is a path Daphne accepts: non-empty segments joined by
 * single "/", no leading or trailing "/", no "." or ".." segment, and no `"`,
 * `<`, `>` or control character.
 *
 * Those characters could break the tag or line that shows the model an id. Ids
 * are refused here rather than escaped there, because the model must be able
 * to send back exactly the id it was shown.
 */
export function isValidDocumentId(documentId: string): boolean {
  if (/["<>\p{Cc}]/u.test(documentId)) return false;

  return documentId
    .split("/")
    .every((segment) => segment !== "" && segment !== "." && segment !== "..");
}

/**
 * The `parents` of a document: itself, each folder above it from the nearest
 * up, then the data source's name.
 *
 * Folder ids are full paths ending in "/", e.g. `runbooks/oncall/pager.md` in
 * data source `ops` gives
 * `["runbooks/oncall/pager.md", "runbooks/oncall/", "runbooks/", "ops"]`.
 * Full paths keep two folders named `oncall` apart. The trailing "/" keeps a
 * folder id from equalling a document id (valid ids never end in "/") or a
 * data source name (names never contain "/"), so a `parents` filter on a
 * folder can't match anything else. Browsing and search filters rely on
 * exactly this shape; change it only together with every stored document.
 */
export function documentParents({
  dataSourceName,
  documentId,
}: {
  dataSourceName: string;
  documentId: string;
}): string[] {
  if (!isValidDocumentId(documentId)) {
    throw new Error(`Invalid document id ${JSON.stringify(documentId)}.`);
  }

  const segments = documentId.split("/");
  const folders = [];
  for (let depth = segments.length - 1; depth > 0; depth--) {
    folders.push(`${segments.slice(0, depth).join("/")}/`);
  }

  return [documentId, ...folders, dataSourceName];
}

function isDocumentRevisionId(value: number): value is DocumentRevisionId {
  return isRowId(value);
}

export function parseDocumentRevisionId(value: unknown): DocumentRevisionId {
  const id = rowIdNumber(value);
  if (!isDocumentRevisionId(id)) {
    throw new Error(`Expected a document revision id, got ${String(value)}.`);
  }
  return id;
}

export function parseDocumentRevision(
  row: Record<string, unknown>,
): DocumentRevision {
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
  if (value === "latest" || value === "superseded" || value === "deleted") {
    return value;
  }
  throw new Error(`Unknown document revision status ${String(value)}.`);
}
