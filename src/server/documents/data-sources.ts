import {
  getDb,
  isRowId,
  parseBoolean,
  parseDate,
  parseInteger,
  parseText,
  rowIdNumber,
} from "../db";
import { KNOBS } from "../knobs";

/** The `data_sources.id` of a data source. */
export type DataSourceId = number & { readonly __brand: "DataSourceId" };

export type DataSource = {
  id: DataSourceId;
  /** The data source's top-level folder in the source bucket. */
  name: string;
  /** Random and never reused: the data source's key in Qdrant. */
  uid: string;
  embeddingModel: string;
  /** Whether PDF pages without a text layer are OCR'd at ingest. */
  ocrEnabled: boolean;
  /**
   * The most tokens one chunk may hold. Stored rather than read from `KNOBS`,
   * so every machine splits a data source the same way.
   */
  maxChunkSize: number;
  createdAt: Date;
};

/**
 * Inserts a data source, with chunks of `KNOBS.defaultChunkTokens`. Throws if
 * one with this name already exists, or if the name contains "/".
 */
export async function createDataSource({
  name,
  embeddingModel,
}: {
  name: string;
  embeddingModel: string;
}): Promise<DataSource> {
  const uid = crypto.randomUUID().replaceAll("-", "");
  const [row] = await getDb()`
    INSERT INTO data_sources (name, uid, embedding_model, max_chunk_size)
    VALUES (${name}, ${uid}, ${embeddingModel}, ${KNOBS.defaultChunkTokens})
    RETURNING *
  `;
  return parseDataSource(row);
}

export async function findDataSource(name: string): Promise<DataSource | null> {
  const [row] = await getDb()`SELECT * FROM data_sources WHERE name = ${name}`;
  return row ? parseDataSource(row) : null;
}

/**
 * Changes the data source's settings; omitted ones stay as they are. Returns
 * null when no data source has this name. Throws when `maxChunkSize` is
 * outside 64–2048 (the table's check).
 *
 * Neither setting changes documents already stored: `rechunk` re-reads them.
 */
export async function updateDataSourceSettings({
  name,
  ocrEnabled,
  maxChunkSize,
}: {
  name: string;
  ocrEnabled?: boolean;
  maxChunkSize?: number;
}): Promise<DataSource | null> {
  const [row] = await getDb()`
    UPDATE data_sources SET
      ocr_enabled = COALESCE(${ocrEnabled ?? null}::boolean, ocr_enabled),
      max_chunk_size = COALESCE(${maxChunkSize ?? null}::integer, max_chunk_size)
    WHERE name = ${name}
    RETURNING *
  `;
  return row ? parseDataSource(row) : null;
}

/**
 * The named data sources, in one query, and the names no data source has.
 * Callers answer "unknown data source" for any missing name rather than
 * acting on the rest.
 */
export async function findDataSources(
  names: string[],
): Promise<{ dataSources: DataSource[]; missing: string[] }> {
  const rows = await getDb()`
    SELECT * FROM data_sources WHERE name = ANY(${names}::text[]) ORDER BY name
  `;
  const dataSources: DataSource[] = rows.map(parseDataSource);
  const found = new Set(dataSources.map((dataSource) => dataSource.name));

  return {
    dataSources,
    missing: names.filter((name) => !found.has(name)),
  };
}

/** Every data source, by name. */
export async function listDataSources(): Promise<DataSource[]> {
  const rows = await getDb()`SELECT * FROM data_sources ORDER BY name`;
  return rows.map(parseDataSource);
}

function isDataSourceId(value: number): value is DataSourceId {
  return isRowId(value);
}

export function parseDataSourceId(value: unknown): DataSourceId {
  const id = rowIdNumber(value);
  if (!isDataSourceId(id)) {
    throw new Error(`Expected a data source id, got ${String(value)}.`);
  }
  return id;
}

function parseDataSource(row: Record<string, unknown>): DataSource {
  return {
    id: parseDataSourceId(row.id),
    name: parseText(row.name),
    uid: parseText(row.uid),
    embeddingModel: parseText(row.embedding_model),
    ocrEnabled: parseBoolean(row.ocr_enabled),
    maxChunkSize: parseInteger(row.max_chunk_size),
    createdAt: parseDate(row.created_at),
  };
}
