import { getDb } from "../db";
import {
  isRowId,
  parseBoolean,
  parseDate,
  parseText,
  rowIdNumber,
} from "./rows";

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
  createdAt: Date;
};

/**
 * Inserts a data source. Throws if one with this name already exists, or if
 * the name contains "/".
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
    INSERT INTO data_sources (name, uid, embedding_model)
    VALUES (${name}, ${uid}, ${embeddingModel})
    RETURNING *
  `;
  return parseDataSource(row);
}

export async function findDataSource(name: string): Promise<DataSource | null> {
  const [row] = await getDb()`SELECT * FROM data_sources WHERE name = ${name}`;
  return row ? parseDataSource(row) : null;
}

/**
 * Turns OCR of PDF pages on or off for the data source. Returns null when no
 * data source has this name.
 */
export async function setDataSourceOcr({
  name,
  ocrEnabled,
}: {
  name: string;
  ocrEnabled: boolean;
}): Promise<DataSource | null> {
  const [row] = await getDb()`
    UPDATE data_sources SET ocr_enabled = ${ocrEnabled}
    WHERE name = ${name}
    RETURNING *
  `;
  return row ? parseDataSource(row) : null;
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
    createdAt: parseDate(row.created_at),
  };
}
