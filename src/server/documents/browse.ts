import { getDb, parseInteger, parseText } from "../db";
import type { DataSource } from "./data-sources";
import { parseDocumentRevision, type DocumentRevision } from "./revisions";

// Browsing reads the latest revisions in Postgres: folder listings, title
// search and tag filters, with no question to embed. Every query keeps
// `status = 'latest'` in its WHERE clause, both for correctness (superseded
// and deleted revisions are not documents any more) and because the browse
// indexes (migration 0003) are partial on that condition: a query without it
// reads the whole table.

/** Results per page when the caller doesn't say. */
export const defaultBrowseLimit = 50;
/** The most results one page may hold. */
export const maxBrowseLimit = 1000;

/** How close a title word must be to the query to match by spelling. */
const wordSimilarityThreshold = 0.5;

export type FolderListing = {
  /**
   * Subfolder ids directly inside the folder, e.g. `runbooks/incidents/`, all
   * of them, on the first page only (empty when `after` is given).
   */
  folders: string[];
  /** Latest revisions of the documents directly inside the folder. */
  documents: DocumentRevision[];
  /** Pass as `after` for the next page of documents; null on the last page. */
  nextAfter: string | null;
};

/**
 * Lists one folder of a data source: its subfolders, and one page of its
 * documents sorted by path. `folder` is a folder id (`runbooks/`), or
 * undefined for the data source's root. Subfolders are listed whole, on the
 * first page: they are derived from every document below the folder (at the
 * root, the whole data source), so an empty folder can't exist. Documents and
 * subfolders are two reads, so an ingest running meanwhile can make them
 * disagree for a moment.
 */
export async function listFolder({
  dataSource,
  folder,
  limit = defaultBrowseLimit,
  after,
}: {
  dataSource: DataSource;
  folder?: string;
  limit?: number;
  after?: string;
}): Promise<FolderListing> {
  checkLimit(limit);

  // A root document's parents are [itself, data source name].
  const parent = folder ?? dataSource.name;
  const sql = getDb();

  // Two independent reads, sent together.
  const documentRowsQuery = sql`
    SELECT * FROM documents
    WHERE data_source_id = ${dataSource.id}
      AND status = 'latest'
      AND parents[2] = ${parent}
      AND document_id > ${after ?? ""}
    ORDER BY document_id
    LIMIT ${limit + 1}
  `;

  // The parents entry right below `parent` is a subfolder when it isn't the
  // document itself (position 1).
  const folderRowsQuery =
    after !== undefined
      ? Promise.resolve([])
      : sql`
    SELECT DISTINCT d.parents[position.i] AS folder
    FROM documents d, generate_subscripts(d.parents, 1) AS position(i)
    WHERE d.data_source_id = ${dataSource.id}
      AND d.status = 'latest'
      AND d.parents @> ARRAY[${parent}]::text[]
      AND position.i >= 2
      AND d.parents[position.i + 1] = ${parent}
    ORDER BY folder
  `;

  const [documentRows, folderRows] = await Promise.all([
    documentRowsQuery,
    folderRowsQuery,
  ]);

  const documents = documentRows.slice(0, limit).map(parseDocumentRevision);

  return {
    folders: folderRows.map((row: { folder: unknown }) =>
      parseText(row.folder),
    ),
    documents,
    nextAfter:
      documentRows.length > limit
        ? documents[documents.length - 1].documentId
        : null,
  };
}

export type FoundDocuments = {
  /** One page of the matches. */
  documents: DocumentRevision[];
  /**
   * Every match, also those outside the page. It is read from the page's rows,
   * so it is 0 when `offset` is past the last match.
   */
  total: number;
};

/**
 * Finds documents across `dataSources`, optionally:
 * - `title`: a substring of the title (any case), or a close spelling of a
 *   word in it (trigram word similarity of at least 0.5), best match first;
 * - `tags`: at least one of the tags;
 * - `under`: a folder id; documents at any depth below it.
 * Without `title`, results are sorted by title. `offset` skips that many
 * matches, to continue after an earlier page.
 *
 * Callers must have checked that the reader may see every data source.
 */
export async function findDocuments({
  dataSources,
  title,
  tags,
  under,
  limit = defaultBrowseLimit,
  offset = 0,
}: {
  dataSources: DataSource[];
  title?: string;
  tags?: string[];
  under?: string;
  limit?: number;
  offset?: number;
}): Promise<FoundDocuments> {
  checkLimit(limit);
  if (dataSources.length === 0 || tags?.length === 0) {
    return { documents: [], total: 0 };
  }

  const sql = getDb();
  const ids = dataSources.map((dataSource) => dataSource.id);

  const conditions = [
    sql`data_source_id = ANY(${ids}::bigint[])`,
    sql`status = 'latest'`,
  ];
  if (tags) conditions.push(sql`tags && ${tags}::text[]`);
  if (under) conditions.push(sql`parents @> ARRAY[${under}]::text[]`);

  const query = title?.trim();
  if (query) {
    conditions.push(
      sql`(title ILIKE ${`%${escapeLike(query)}%`} OR ${query} <% title)`,
    );
  }

  const where = conditions.reduce(
    (all, condition) => sql`${all} AND ${condition}`,
  );
  const order = query
    ? // Titles containing the query come before titles that only resemble it.
      sql`(title ILIKE ${`%${escapeLike(query)}%`}) DESC,
          word_similarity(${query}, title) DESC, title, document_id`
    : sql`title, document_id`;

  const select = (tx: typeof sql) => tx`
    SELECT *, count(*) OVER ()::integer AS total
    FROM documents
    WHERE ${where}
    ORDER BY ${order}
    LIMIT ${limit} OFFSET ${offset}
  `;
  if (!query) return parseFoundDocuments(await select(sql));

  const rows = await sql.begin(async (tx) => {
    // `<%` compares with this threshold; the default 0.6 misses one-letter
    // typos in short words ("falover" scores 0.55 against "… failover").
    await tx`
      SELECT set_config(
        'pg_trgm.word_similarity_threshold',
        ${String(wordSimilarityThreshold)},
        true
      )
    `;
    return select(tx);
  });

  return parseFoundDocuments(rows);
}

function parseFoundDocuments(rows: Record<string, unknown>[]): FoundDocuments {
  return {
    documents: rows.map(parseDocumentRevision),
    total: rows.length > 0 ? parseInteger(rows[0].total) : 0,
  };
}

function checkLimit(limit: number) {
  if (!Number.isInteger(limit) || limit < 1 || limit > maxBrowseLimit) {
    throw new Error(
      `limit must be a whole number from 1 to ${maxBrowseLimit}.`,
    );
  }
}

/** Makes `%`, `_` and `\` in user text match themselves in ILIKE. */
function escapeLike(text: string): string {
  return text.replace(/[\\%_]/g, (character) => `\\${character}`);
}
