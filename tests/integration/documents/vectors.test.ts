import { afterAll, describe, expect, test } from "bun:test";
import {
  countChunkPoints,
  createChunkCollections,
  writeChunkPoints,
  type DataSource,
} from "@/server/documents";
import { qdrantUrl } from "@/server/env";
import {
  createScratchDataSource,
  removeScratchDataSource,
} from "../../support/scratch";

// The collection setup `bun run qdrant:init` runs, read back from the test
// Qdrant over its REST API: the documents module is the only code that uses
// the Qdrant client.

type CollectionSetup = {
  vectors: unknown;
  hnsw: { m: number; payload_m: number };
  payloadIndexes: Record<string, unknown>;
};

async function readSetup(collection: string): Promise<CollectionSetup> {
  const url = new URL(
    `collections/${encodeURIComponent(collection)}`,
    `${qdrantUrl(process.env.QDRANT_URL)}/`,
  );
  const response = await fetch(url);
  if (!response.ok) throw new Error(`Qdrant answered ${response.status}`);

  const { result } = await response.json();
  // Each index's schema, without the point counts that change with data.
  const payloadIndexes = Object.fromEntries(
    Object.entries(result.payload_schema).map(([field, index]) => [
      field,
      typeof index === "object" && index !== null && "params" in index
        ? index.params
        : null,
    ]),
  );

  return {
    vectors: result.config.params.vectors,
    hnsw: result.config.hnsw_config,
    payloadIndexes,
  };
}

let dataSource: DataSource | undefined;

afterAll(async () => {
  if (dataSource) await removeScratchDataSource(dataSource.name);
});

describe("createChunkCollections", () => {
  test("each data source gets its own graph, and every filtered field an index", async () => {
    const [{ collection }] = await createChunkCollections();

    const setup = await readSetup(collection);

    expect(setup.vectors).toEqual({ size: 1536, distance: "Cosine" });
    // No graph over the whole collection: one per data source instead.
    expect(setup.hnsw).toMatchObject({ m: 0, payload_m: 16 });
    expect(setup.payloadIndexes).toEqual({
      data_source_uid: { type: "keyword", is_tenant: true },
      document_id: { type: "keyword" },
      parents: { type: "keyword", enable_hnsw: false },
      tags: { type: "keyword" },
      source_updated_at: expect.objectContaining({ type: "integer" }),
    });
  });

  test("running the setup again keeps the collection, its indexes and its chunks", async () => {
    const [{ collection }] = await createChunkCollections();
    const before = await readSetup(collection);
    dataSource = await createScratchDataSource("setup");
    await writeChunkPoints({
      dataSource,
      points: [
        {
          vector: new Array<number>(1536).fill(0.01),
          payload: {
            documentId: "kept.md",
            parents: ["kept.md", dataSource.name],
            tags: [],
            sourceUpdatedAt: new Date(),
            chunkIndex: 0,
            chunkHash: "kept",
            text: "kept",
          },
        },
      ],
    });

    const again = await createChunkCollections();

    expect(again).toEqual([{ collection, isNew: false }]);
    expect(await readSetup(collection)).toEqual(before);
    expect(await countChunkPoints({ dataSource, filter: {} })).toBe(1);
  });
});
