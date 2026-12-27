import { QdrantClient, type Schemas } from "@qdrant/js-client-rest";
import { parseInteger, parseText, parseTextArray } from "../db";
import { qdrantApiKey, qdrantUrl } from "../env";
import type { DataSource } from "./data-sources";
import { embeddingDimensions, embeddingModels } from "./embedder";
import { groupTagsByKey } from "./tags";

// Daphne's only access to Qdrant: no other file imports the client.
//
// Every data source shares one collection per embedding model, so the
// `data_source_uid` field is all that keeps them apart. Every function here
// takes the data source it acts on and adds that field itself: to the filter
// of every read, update and delete, and to the payload of every write. A
// caller cannot reach another data source's chunks, or forget the filter.

/** What a chunk point stores besides its vector and its data source. */
export type ChunkPayload = {
  documentId: string;
  parents: string[];
  tags: string[];
  sourceUpdatedAt: Date;
  chunkIndex: number;
  chunkHash: string;
  text: string;
};

export type ChunkPoint = { vector: number[]; payload: ChunkPayload };

/** Selects chunks within one data source. No field selects all of them. */
export type ChunkFilter = { documentId?: string };

/**
 * Narrows a search within one data source. `in` keeps chunks with at least
 * one of the values; for tags, at least one of each kind (`groupTagsByKey`),
 * so an empty list of tags filters nothing: `searchDocuments` returns early.
 * `not` drops chunks with any of the values. Time bounds are exact: `gt`
 * excludes the bound, `gte` includes it.
 */
export type ChunkSearchFilter = {
  parents?: { in?: string[]; not?: string[] };
  tags?: { in?: string[]; not?: string[] };
  sourceUpdatedAt?: { gt?: Date; gte?: Date; lt?: Date; lte?: Date };
};

/**
 * Creates each model's collection and its payload indexes, skipping what
 * already exists, so it is safe to run again (`bun run qdrant:init`).
 *
 * Settings: `m: 0` builds no graph over the whole collection, and
 * `payload_m: 16` builds one graph per indexed keyword value with enough
 * points, so each data source gets its own graph. Qdrant builds those graphs
 * later, in the background, and only for fields indexed by then: the indexes
 * must exist before any data.
 */
export async function createChunkCollections(): Promise<
  { collection: string; isNew: boolean }[]
> {
  const client = qdrant();
  const results = [];

  for (const { embeddingModel, dimensions } of embeddingModels) {
    const collection = collectionName(embeddingModel, dimensions);
    const { exists } = await client.collectionExists(collection);

    if (!exists) {
      await client.createCollection(collection, {
        // OpenAI vectors are already unit length, so Cosine ranks like Dot;
        // it guards against a model whose vectors aren't, where Dot would let
        // vector length skew the ranking.
        vectors: { size: dimensions, distance: "Cosine" },
        hnsw_config: { m: 0, payload_m: 16 },
      });
    }

    // Creating an index that exists is a no-op with the same schema, and
    // replaces it with a new one.
    for (const [field, schema] of payloadIndexes) {
      await client.createPayloadIndex(collection, {
        field_name: field,
        field_schema: schema,
        wait: true,
      });
    }

    results.push({ collection, isNew: !exists });
  }

  return results;
}

/**
 * The fields search and ingest filter on. `chunk_index`, `chunk_hash` and
 * `text` are only read back, so they have none.
 */
const payloadIndexes: [string, Schemas["PayloadFieldSchema"]][] = [
  // Every call filters on it. As a tenant, each data source's points are also
  // stored together on disk.
  ["data_source_uid", { type: "keyword", is_tenant: true }],
  ["document_id", { type: "keyword" }],
  // Filterable without graphs of its own: the data source name is in every
  // chunk's `parents`, so its graph would repeat the data source's graph, and
  // each folder's would repeat part of it.
  ["parents", { type: "keyword", enable_hnsw: false }],
  ["tags", { type: "keyword" }],
  ["source_updated_at", { type: "integer" }],
];

/**
 * Writes chunks under random ids: callers delete a document's
 * old points first, so a retry never leaves duplicates.
 */
export async function writeChunkPoints({
  dataSource,
  points,
}: {
  dataSource: DataSource;
  points: ChunkPoint[];
}): Promise<void> {
  const collection = collectionFor(dataSource);

  // Batches of 128 keep each request small.
  for (let start = 0; start < points.length; start += 128) {
    await qdrant().upsert(collection, {
      wait: true,
      points: points.slice(start, start + 128).map((point) => ({
        id: crypto.randomUUID(),
        vector: point.vector,
        payload: {
          ...storedPayload(point.payload),
          data_source_uid: dataSource.uid,
        },
      })),
    });
  }
}

export async function deleteChunkPoints({
  dataSource,
  filter,
}: {
  dataSource: DataSource;
  filter: ChunkFilter;
}): Promise<void> {
  await qdrant().delete(collectionFor(dataSource), {
    wait: true,
    filter: scopedFilter(dataSource, filter),
  });
}

/** Yields matching chunks, with their vectors when asked (for reuse). */
export async function* readChunkPoints({
  dataSource,
  filter,
  withVectors,
}: {
  dataSource: DataSource;
  filter: ChunkFilter;
  withVectors: boolean;
}): AsyncGenerator<{ payload: ChunkPayload; vector: number[] | null }> {
  for await (const point of scrollPoints({
    dataSource,
    filter,
    withPayload: true,
    withVector: withVectors,
  })) {
    yield {
      payload: parseChunkPayload(point.payload),
      vector: withVectors ? parseVector(point.vector) : null,
    };
  }
}

/**
 * How many chunks each document of the data source has in Qdrant, read
 * without vectors or text. Repairs compare it with Postgres.
 */
export async function countChunksByDocument(
  dataSource: DataSource,
): Promise<Map<string, number>> {
  const counts = new Map<string, number>();

  for await (const point of scrollPoints({
    dataSource,
    filter: {},
    withPayload: ["document_id"],
    withVector: false,
  })) {
    const documentId = parseText(point.payload?.document_id);
    counts.set(documentId, (counts.get(documentId) ?? 0) + 1);
  }

  return counts;
}

/** Every matching point of the data source, 1,024 per request. */
async function* scrollPoints({
  dataSource,
  filter,
  withPayload,
  withVector,
}: {
  dataSource: DataSource;
  filter: ChunkFilter;
  withPayload: true | string[];
  withVector: boolean;
}): AsyncGenerator<Schemas["Record"]> {
  const collection = collectionFor(dataSource);
  let offset: Schemas["ExtendedPointId"] | null = null;

  do {
    const page = await qdrant().scroll(collection, {
      filter: scopedFilter(dataSource, filter),
      limit: 1024,
      offset: offset ?? undefined,
      with_payload: withPayload,
      with_vector: withVector,
    });
    yield* page.points;

    // The next page's first point id, or nothing after the last page.
    const next = page.next_page_offset;
    offset = typeof next === "string" || typeof next === "number" ? next : null;
  } while (offset !== null);
}

/** Changes document metadata on every matching chunk, without re-embedding. */
export async function updateChunkMetadata({
  dataSource,
  filter,
  metadata,
}: {
  dataSource: DataSource;
  filter: ChunkFilter;
  metadata: Partial<Pick<ChunkPayload, "parents" | "tags" | "sourceUpdatedAt">>;
}): Promise<void> {
  const payload: Record<string, unknown> = {};
  if (metadata.parents) payload.parents = metadata.parents;
  if (metadata.tags) payload.tags = metadata.tags;
  if (metadata.sourceUpdatedAt) {
    payload.source_updated_at = metadata.sourceUpdatedAt.getTime();
  }

  await qdrant().setPayload(collectionFor(dataSource), {
    wait: true,
    payload,
    filter: scopedFilter(dataSource, filter),
  });
}

/** The `limit` chunks nearest to `vector`, best first. */
export async function searchChunkPoints({
  dataSource,
  vector,
  filter,
  limit,
}: {
  dataSource: DataSource;
  vector: number[];
  filter: ChunkSearchFilter;
  limit: number;
}): Promise<{ score: number; payload: ChunkPayload }[]> {
  const must = scopedConditions(dataSource, {});
  const mustNot: Schemas["Condition"][] = [];

  const { parents, tags } = filter;
  if (parents?.in) must.push({ key: "parents", match: { any: parents.in } });
  for (const group of groupTagsByKey(tags?.in ?? [])) {
    must.push({ key: "tags", match: { any: group } });
  }

  for (const key of ["parents", "tags"] as const) {
    const values = filter[key]?.not;
    if (values?.length) mustNot.push({ key, match: { any: values } });
  }

  const time = filter.sourceUpdatedAt;
  if (time) {
    must.push({
      key: "source_updated_at",
      range: {
        gt: time.gt?.getTime(),
        gte: time.gte?.getTime(),
        lt: time.lt?.getTime(),
        lte: time.lte?.getTime(),
      },
    });
  }

  const { points } = await qdrant().query(collectionFor(dataSource), {
    query: vector,
    filter: { must, must_not: mustNot },
    limit,
    with_payload: true,
  });

  return points.map((point) => ({
    score: point.score,
    payload: parseChunkPayload(point.payload),
  }));
}

export async function countChunkPoints({
  dataSource,
  filter,
}: {
  dataSource: DataSource;
  filter: ChunkFilter;
}): Promise<number> {
  const { count } = await qdrant().count(collectionFor(dataSource), {
    filter: scopedFilter(dataSource, filter),
    exact: true,
  });

  return count;
}

let client: QdrantClient | undefined;

function qdrant(): QdrantClient {
  return (client ??= new QdrantClient({
    url: qdrantUrl(process.env.QDRANT_URL),
    apiKey: qdrantApiKey(process.env.QDRANT_API_KEY),
  }));
}

function collectionName(embeddingModel: string, dimensions: number): string {
  return `chunks_${embeddingModel}_${dimensions}`;
}

/** A data source's collection, from the model its vectors come from. */
function collectionFor(dataSource: DataSource): string {
  return collectionName(
    dataSource.embeddingModel,
    embeddingDimensions(dataSource.embeddingModel),
  );
}

/** The caller's filter, always within the data source. */
function scopedFilter(
  dataSource: DataSource,
  filter: ChunkFilter,
): Schemas["Filter"] {
  return { must: scopedConditions(dataSource, filter) };
}

/** The conditions of `scopedFilter`, the data source's always first. */
function scopedConditions(
  dataSource: DataSource,
  filter: ChunkFilter,
): Schemas["Condition"][] {
  const must: Schemas["Condition"][] = [
    { key: "data_source_uid", match: { value: dataSource.uid } },
  ];
  if (filter.documentId !== undefined) {
    must.push({ key: "document_id", match: { value: filter.documentId } });
  }
  return must;
}

function storedPayload(payload: ChunkPayload): Record<string, unknown> {
  return {
    document_id: payload.documentId,
    parents: payload.parents,
    tags: payload.tags,
    source_updated_at: payload.sourceUpdatedAt.getTime(),
    chunk_index: payload.chunkIndex,
    chunk_hash: payload.chunkHash,
    text: payload.text,
  };
}

function parseChunkPayload(payload: unknown): ChunkPayload {
  if (typeof payload !== "object" || payload === null) {
    throw new Error("Expected a chunk payload.");
  }

  const fields: Record<string, unknown> = { ...payload };
  return {
    documentId: parseText(fields.document_id),
    parents: parseTextArray(fields.parents),
    tags: parseTextArray(fields.tags),
    sourceUpdatedAt: new Date(parseInteger(fields.source_updated_at)),
    chunkIndex: parseInteger(fields.chunk_index),
    chunkHash: parseText(fields.chunk_hash),
    text: parseText(fields.text),
  };
}

function parseVector(vector: unknown): number[] {
  if (
    !Array.isArray(vector) ||
    !vector.every((value) => typeof value === "number")
  ) {
    throw new Error("Expected a single dense vector.");
  }

  return vector;
}
