import { getDb } from "../db";
import { isRowId, parseDate, parseText, rowIdNumber } from "./rows";

/** The `data_sources.id` of a data source. */
export type DataSourceId = number & { readonly __brand: "DataSourceId" };

export type DataSource = {
  id: DataSourceId;
  /** The data source's top-level folder in the source bucket. */
  name: string;
  /** Random and never reused: the data source's key in Qdrant and Elasticsearch. */
  internalId: string;
  embeddingModel: string;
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
  const internalId = crypto.randomUUID().replaceAll("-", "");
  const [row] = await getDb()`
    INSERT INTO data_sources (name, internal_id, embedding_model)
    VALUES (${name}, ${internalId}, ${embeddingModel})
    RETURNING *
  `;
  return parseDataSource(row);
}

export async function findDataSource(name: string): Promise<DataSource | null> {
  const [row] = await getDb()`SELECT * FROM data_sources WHERE name = ${name}`;
  return row ? parseDataSource(row) : null;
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
    internalId: parseText(row.internal_id),
    embeddingModel: parseText(row.embedding_model),
    createdAt: parseDate(row.created_at),
  };
}
