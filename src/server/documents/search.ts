import type { DataSource } from "./data-sources";
import { findLatestRevisions, type DocumentRevisionId } from "./revisions";
import { embedTexts } from "./embedder";
import {
  searchChunkPoints,
  type ChunkPayload,
  type ChunkSearchFilter,
} from "./vectors";

/** The most results one search returns. */
export const maxSearchTopK = 1024;

/** Qdrant queries one search sends at once, however many data sources. */
const searchConcurrency = 16;

export type SearchFilter = ChunkSearchFilter;

/** One chunk found by a search, with the document revision it belongs to. */
export type SearchHit = {
  /** Cosine similarity to the query: higher is closer. */
  score: number;
  dataSource: string;
  documentId: string;
  /**
   * The document's latest revision when the search ran. While the document
   * is being rewritten the chunk may come from either side of the rewrite:
   * its text can be newer than this revision (the new chunks are written
   * before the new row) or older (the row changed between this search's two
   * reads). An answer keeps its own copy of `text` for that reason.
   */
  revisionId: DocumentRevisionId;
  title: string;
  parents: string[];
  tags: string[];
  sourceUpdatedAt: Date;
  chunkIndex: number;
  text: string;
};

/**
 * The `topK` chunks closest to `query` across `dataSources`, best first.
 *
 * Each data source is searched on its own, with the same filter, and the
 * hits are merged by score. Hits whose document has no latest revision (a
 * leftover point, or a new document whose row isn't written yet) are dropped
 * and logged once per document. A delete that runs between this search's
 * Qdrant and Postgres reads can still let that document's chunks through
 * once: the delete removes the points before it marks the row.
 *
 * Filters apply to the chunks' Qdrant payload, while a hit's title, parents,
 * tags and time come from Postgres; during a metadata update the two can
 * differ for a moment.
 *
 * Callers must have checked that the reader may see every data source
 * passed: this function applies no access rules of its own.
 */
export async function searchDocuments({
  query,
  dataSources,
  topK,
  filter = {},
}: {
  query: string;
  dataSources: DataSource[];
  topK: number;
  filter?: SearchFilter;
}): Promise<SearchHit[]> {
  if (query.trim() === "") throw new Error("A search needs a query.");
  if (!Number.isInteger(topK) || topK < 1 || topK > maxSearchTopK) {
    throw new Error(`topK must be a whole number from 1 to ${maxSearchTopK}.`);
  }

  // An empty `in` list allows no value at all.
  if (filter.parents?.in?.length === 0 || filter.tags?.in?.length === 0) {
    return [];
  }

  // One embedding per model, shared by its data sources.
  const vectorByModel = new Map<string, number[]>();
  for (const model of new Set(dataSources.map((d) => d.embeddingModel))) {
    const [vector] = await embedTexts({
      embeddingModel: model,
      texts: [query],
      purpose: "search",
    });
    vectorByModel.set(model, vector);
  }

  const candidates: {
    dataSource: DataSource;
    score: number;
    payload: ChunkPayload;
  }[] = [];
  let next = 0;

  const worker = async () => {
    while (next < dataSources.length) {
      const dataSource = dataSources[next++];
      const vector = vectorByModel.get(dataSource.embeddingModel);
      if (!vector) throw new Error(`No query vector for ${dataSource.name}.`);

      const points = await searchChunkPoints({
        dataSource,
        vector,
        filter,
        limit: topK,
      });
      for (const point of points) candidates.push({ dataSource, ...point });
    }
  };

  await Promise.all(
    Array.from(
      { length: Math.min(searchConcurrency, dataSources.length) },
      worker,
    ),
  );
  candidates.sort((a, b) => b.score - a.score);

  // One lookup per document, however many of its chunks were hits.
  const documents = new Map(
    candidates.map(({ dataSource, payload }) => [
      revisionKey(dataSource.id, payload.documentId),
      { dataSourceId: dataSource.id, documentId: payload.documentId },
    ]),
  );
  const revisions = await findLatestRevisions([...documents.values()]);
  const revisionByKey = new Map(
    revisions.map((revision) => [
      revisionKey(revision.dataSourceId, revision.documentId),
      revision,
    ]),
  );

  const hits: SearchHit[] = [];
  const orphans = new Set<string>();
  for (const { dataSource, score, payload } of candidates) {
    const key = revisionKey(dataSource.id, payload.documentId);
    const revision = revisionByKey.get(key);
    if (!revision) {
      if (!orphans.has(key)) {
        orphans.add(key);
        console.warn(
          `Search skipped chunks of ${dataSource.name}/${payload.documentId}: ` +
            "the document has no latest revision.",
        );
      }
      continue;
    }

    hits.push({
      score,
      dataSource: dataSource.name,
      documentId: payload.documentId,
      revisionId: revision.id,
      title: revision.title,
      parents: revision.parents,
      tags: revision.tags,
      sourceUpdatedAt: revision.sourceUpdatedAt,
      chunkIndex: payload.chunkIndex,
      text: payload.text,
    });

    if (hits.length === topK) break;
  }

  return hits;
}

function revisionKey(dataSourceId: number, documentId: string): string {
  return JSON.stringify([dataSourceId, documentId]);
}
