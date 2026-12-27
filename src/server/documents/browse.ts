import { getDb, parseBoolean, parseInteger, parseText } from "../db";
import type { DataSource } from "./data-sources";
import { parseDocumentRevision, type DocumentRevision } from "./revisions";
import { groupTagsByKey, tagKey } from "./tags";

// Browsing reads the latest revisions in Postgres: folder listings, title
// search, tag filters and which tags exist, with no question to embed. Every
// query keeps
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

/**
 * Which documents to look at. `{ dataSources: [jira] }` is all of Jira, and
 * `{ dataSources: [handbook], under: "travel/" }` one folder of the handbook.
 */
type DocumentScope = {
  /** None gives nothing, and so does an empty list of `tags`. */
  dataSources: DataSource[];
  /** A folder id, or one document's: that document, or all below the folder. */
  under?: string;
  tags?: string[];
};

/** The condition on `documents` that every read of a scope shares. */
function isInScope({ dataSources, under, tags }: DocumentScope) {
  const sql = getDb();
  const ids = dataSources.map((dataSource) => dataSource.id);

  const conditions = [
    sql`data_source_id = ANY(${ids}::bigint[])`,
    sql`status = 'latest'`,
  ];
  if (tags?.length === 0) conditions.push(sql`FALSE`);
  for (const group of groupTagsByKey(tags ?? [])) {
    conditions.push(sql`tags && ${group}::text[]`);
  }
  if (under) conditions.push(sql`parents @> ARRAY[${under}]::text[]`);

  return conditions.reduce((all, condition) => sql`${all} AND ${condition}`);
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
 * - `tags`: at least one tag of each kind given (`groupTagsByKey`), so P1
 *   and in review finds what is both;
 * - `under`: a folder id; documents at any depth below it.
 * Without `title`, results are sorted by title. `offset` skips that many
 * matches, to continue after an earlier page.
 *
 * Callers must have checked that the reader may see every data source.
 */
export async function findDocuments({
  title,
  limit = defaultBrowseLimit,
  offset = 0,
  ...scope
}: DocumentScope & {
  title?: string;
  limit?: number;
  offset?: number;
}): Promise<FoundDocuments> {
  checkLimit(limit);

  const sql = getDb();
  const query = title?.trim();
  const where = query
    ? sql`${isInScope(scope)}
        AND (title ILIKE ${`%${escapeLike(query)}%`} OR ${query} <% title)`
    : isInScope(scope);

  // Two data sources can hold the same title and document id. Without the data
  // source, such a tie could change order between pages, which repeats one of
  // the documents and leaves out the other.
  const byTitle = sql`title, document_id, data_source_id`;
  const order = query
    ? // Titles containing the query come before titles that only resemble it.
      sql`(title ILIKE ${`%${escapeLike(query)}%`}) DESC,
          word_similarity(${query}, title) DESC, ${byTitle}`
    : byTitle;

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

const TAG_MATCHING = {
  /** From 0 to 1. Low enough for "nimbus helth" to find "NimbusHealth". */
  minSimilarity: 0.4,
  /** The same for a tag that exists, so is probably not a misspelling. */
  minSimilarityToExisting: 0.6,
  /** All values of a key are suggested when it has at most this many. */
  maxValuesToSuggest: 30,
  /** The most tags suggested for one tag. */
  maxRelatedTags: 10,
} as const;

export type TagCount = {
  tag: string;
  /** Latest documents that have it. */
  documents: number;
};

export type TagMatches = {
  /** Best match first. */
  tags: TagCount[];
  /** Every match, also those past the limit. */
  total: number;
};

/**
 * Finds the tags spelled like `query`, ignoring case, spaces and punctuation:
 * the query is or stands in their value ("nimbus"), starts them ("status",
 * "customer nimbus"), is a close spelling of their value ("nimbus helth"), or
 * names their key ("customers"). A value equal to the query comes first, then
 * the tags whose key is the query.
 *
 * It compares letters, not meaning: "closed" doesn't find `status:merged`.
 */
export async function findTags({
  query,
  limit,
  ...scope
}: DocumentScope & { query: string; limit: number }): Promise<TagMatches> {
  checkLimit(limit);

  const sql = getDb();
  const key = tagKey(query) ?? query.trim().toLowerCase();
  const rows = await sql`
    WITH wanted AS MATERIALIZED (
      SELECT ${tagParts()} FROM (SELECT ${query}::text AS tag) AS given
    ),
    stored AS (${storedTags(scope)}),
    matches AS (
      SELECT stored.tag, stored.key, stored.documents, ${closeness()} AS closeness
      FROM stored, wanted
    )
    SELECT tag, documents, count(*) OVER ()::integer AS total
    FROM matches
    WHERE closeness > 0
    ORDER BY closeness = 1 DESC, key IS NOT DISTINCT FROM ${key}::text DESC,
      closeness DESC, documents DESC, tag
    LIMIT ${limit}
  `;

  return parseTagMatches(rows);
}

export type TagKeyCount = {
  /** Null for the labels. */
  key: string | null;
  /** How many different tags have the key. */
  tags: number;
  documents: number;
  /** The key's most used tag. */
  example: string;
};

/** Lists the keys of the tags in scope, those on most documents first. */
export async function listTagKeys(
  scope: DocumentScope,
): Promise<TagKeyCount[]> {
  const sql = getDb();
  const rows = await sql`
    SELECT ${tagKeyOf(sql`tag`)} AS key,
      count(DISTINCT tag)::integer AS tags,
      count(DISTINCT documents.id)::integer AS documents,
      mode() WITHIN GROUP (ORDER BY tag) AS example
    FROM documents, unnest(tags) AS tag
    WHERE ${isInScope(scope)}
    GROUP BY key
    ORDER BY documents DESC, key
  `;

  return rows.map((row: Record<string, unknown>) => ({
    key: row.key === null ? null : parseText(row.key),
    tags: parseInteger(row.tags),
    documents: parseInteger(row.documents),
    example: parseText(row.example),
  }));
}

export type TagCheck = {
  tag: string;
  /** Whether a document in scope has exactly this tag. */
  exists: boolean;
  related: TagMatches;
};

/**
 * For each tag of a filter: does a document in scope have it, and which other
 * tags in scope are related to it? A tag is related when it has:
 * - the same key, if that key has at most `maxValuesToSuggest` tags:
 *   `status:Closed` gives `status:Resolved` and every other status;
 * - a similar spelling: `customer:Nimbus Health` gives `customer:NimbusHealth`.
 *   Its key may differ only when the filter's tag doesn't exist: `client:Acme`
 *   gives `customer:Acme`.
 *
 * It doesn't know that Resolved means closed: the model reads the list and
 * chooses. Tags already in the filter are left out.
 */
export async function checkTags({
  tags,
  ...scope
}: {
  dataSources: DataSource[];
  under?: string;
  tags: string[];
}): Promise<TagCheck[]> {
  const sql = getDb();
  const wantedTags = [...new Set(tags)];
  const rows = await sql`
    WITH stored AS (${storedTags(scope)}),
    sized AS MATERIALIZED (
      SELECT *, count(*) OVER (PARTITION BY key) AS key_tags FROM stored
    ),
    wanted AS MATERIALIZED (
      SELECT position, ${tagParts()},
        EXISTS (SELECT FROM stored WHERE stored.tag = given.tag) AS is_used
      FROM unnest(${wantedTags}::text[]) WITH ORDINALITY AS given(tag, position)
    )
    SELECT wanted.tag AS wanted_tag, wanted.is_used, related.*
    FROM wanted
    LEFT JOIN LATERAL (
      SELECT tag, documents, count(*) OVER ()::integer AS total,
        row_number() OVER (
          ORDER BY closeness = 1 DESC, has_same_key DESC, closeness DESC,
            documents DESC, tag
        ) AS rank
      FROM (
        SELECT stored.*, ${closeness()} AS closeness,
          stored.key IS NOT DISTINCT FROM wanted.key AS has_same_key
        FROM sized AS stored
        WHERE stored.tag <> ALL(${wantedTags}::text[])
      ) AS other
      WHERE (has_same_key AND key IS NOT NULL
          AND key_tags <= ${TAG_MATCHING.maxValuesToSuggest})
        OR (NOT wanted.is_used AND closeness > 0)
        OR (has_same_key AND closeness >= ${TAG_MATCHING.minSimilarityToExisting})
      ORDER BY rank
      LIMIT ${TAG_MATCHING.maxRelatedTags}
    ) AS related ON TRUE
    ORDER BY wanted.position, related.rank
  `;

  const rowsByTag = Map.groupBy(rows, (row: Record<string, unknown>) =>
    parseText(row.wanted_tag),
  );
  return [...rowsByTag].map(([tag, tagRows]) => ({
    tag,
    exists: parseBoolean(tagRows[0].is_used),
    // A tag with nothing related has one row, without a related tag.
    related: parseTagMatches(tagRows.filter((row) => row.tag !== null)),
  }));
}

function parseTagMatches(rows: Record<string, unknown>[]): TagMatches {
  return {
    tags: rows.map((row) => ({
      tag: parseText(row.tag),
      documents: parseInteger(row.documents),
    })),
    total: rows.length === 0 ? 0 : parseInteger(rows[0].total),
  };
}

/** The tags of the documents in scope, each with its parts and its count. */
function storedTags(scope: DocumentScope) {
  return getDb()`
    SELECT ${tagParts()}, given.documents
    FROM (
      SELECT tag, count(*)::integer AS documents
      FROM documents, LATERAL (SELECT DISTINCT unnest(tags) AS tag) AS own_tags
      WHERE ${isInScope(scope)}
      GROUP BY tag
    ) AS given
  `;
}

/** What `closeness` compares, from a row `given` with a `tag`. */
function tagParts() {
  const sql = getDb();
  // The whole tag when it has no `:`, whose position is then 0.
  const value = sql`substr(given.tag, position(':' IN given.tag) + 1)`;

  return sql`given.tag, ${tagKeyOf(sql`given.tag`)} AS key, ${value} AS value,
    trim(${lettersOf(sql`given.tag`, " ")}) AS words,
    ${lettersOf(value, "")} AS value_letters`;
}

/**
 * `tagKey` in SQL. Lower case differs between the two for a few rare letters,
 * such as `İ`, which only changes the order of the tags found.
 */
function tagKeyOf(tag: Bun.SQL.Query<unknown>) {
  return getDb()`nullif(lower(trim(substring(${tag} FROM '^([^:]*):'))), '')`;
}

/** Text without case, and with each run of spaces and punctuation replaced. */
function lettersOf(text: Bun.SQL.Query<unknown>, separator: "" | " ") {
  return getDb()`
    regexp_replace(lower(${text}), '[^[:alnum:]]+', ${separator}, 'g')
  `;
}

/**
 * Scores a stored tag against the wanted one. For `customer:NimbusHealth`:
 * - 1, the same value: "nimbus health";
 * - 0.9, part of the value, or the start of the tag: "nimbus", "customer nim";
 * - 0.4 to 1, a close spelling of the value: "nimbus helth";
 * - 0.1, only the key: "customers";
 * - 0, no match: "tom", although "customer" contains it.
 */
function closeness() {
  const { minSimilarity } = TAG_MATCHING;

  return getDb()`
    CASE
      WHEN wanted.value_letters <> ''
        AND wanted.value_letters = stored.value_letters THEN 1
      WHEN wanted.value_letters <> ''
        AND position(wanted.value_letters IN stored.value_letters) > 0 THEN 0.9
      WHEN wanted.words <> ''
        AND starts_with(stored.words, wanted.words) THEN 0.9
      WHEN similarity(stored.value, wanted.value) >= ${minSimilarity}
        THEN similarity(stored.value, wanted.value)
      WHEN wanted.key IS NULL
        AND strict_word_similarity(stored.key, wanted.value) >= 0.5 THEN 0.1
      ELSE 0
    END
  `;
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
