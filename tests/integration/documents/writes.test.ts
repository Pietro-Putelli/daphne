import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  test,
} from "bun:test";
import {
  deleteChunkPoints,
  deleteDocument,
  findLatestRevision,
  readChunkPoints,
  recordRevision,
  renderDocumentTree,
  splitDocument,
  tokenizerFor,
  updateChunkMetadata,
  upsertDocument,
  writeChunkPoints,
  type DataSource,
  type DocumentInput,
  type DocumentRevision,
  type NewDocumentRevision,
  type UpsertResult,
} from "@/server/documents";
import { getDb } from "@/server/db";
import { qdrantUrl, tikaUrl } from "@/server/env";
import { fakeOpenAi } from "../../support/fake-openai";
import {
  createScratchDataSource,
  removeScratchDataSource,
} from "../../support/scratch";

// upsertDocument and deleteDocument against the real Postgres and Qdrant,
// with OpenAI faked. Every test writes its own document ids in one shared
// scratch data source, so they don't depend on each other.

let dataSource: DataSource;
let openAi: ReturnType<typeof fakeOpenAi>;

/**
 * The data source with chunks of at most 64 tokens, the smallest allowed:
 * each paragraph below then gets a chunk of its own.
 */
let smallChunks: DataSource;

beforeAll(async () => {
  openAi = fakeOpenAi({
    realOrigins: [
      qdrantUrl(process.env.QDRANT_URL),
      tikaUrl(process.env.TIKA_URL),
    ],
  });
  dataSource = await createScratchDataSource("writes");
  smallChunks = { ...dataSource, maxChunkSize: 64 };
});

beforeEach(() => {
  openAi.takeReceived();
});

afterAll(async () => {
  openAi.restore();
  // Unset when the database was unreachable in beforeAll.
  if (dataSource) await removeScratchDataSource(dataSource.name);
});

/** Paragraphs of about 30 tokens: two never fit in one 64-token chunk. */
const paragraphs = [
  "When the primary database stops answering health checks for two minutes in a row, the on-call engineer promotes the replica in the second zone and announces it in the incident channel.",
  "Before promoting, confirm the replica lag is under five seconds on the replication dashboard, and stop every writer so that no committed transaction is lost during the switch.",
  "After the promotion, point the connection pooler at the new primary, then restart the application pods one deployment at a time while watching the error rate closely.",
  "Finally write the incident summary within one hour, listing the timeline, the impact on customers, the root cause if known and every follow-up action with its owner.",
];

function documentOf(
  documentId: string,
  changes: Partial<Omit<DocumentInput, "content">> & {
    paragraphs?: string[];
  } = {},
): DocumentInput {
  const { paragraphs: texts = paragraphs, ...fields } = changes;

  return {
    documentId,
    title: "Database failover",
    author: null,
    content: {
      prefix: null,
      content: null,
      sections: texts.map((text) => ({
        prefix: null,
        content: `${text}\n`,
        sections: [],
      })),
    },
    mimeType: "text/markdown",
    tags: ["runbook"],
    sourceUpdatedAt: new Date("2026-12-01T10:00:00Z"),
    s3Etag: '"etag-1"',
    ...fields,
  };
}

/** The chunks the document must have in Qdrant: what the splitter makes of it. */
function expectedChunks(source: DataSource, document: DocumentInput) {
  const tokenizer = tokenizerFor(source.embeddingModel);
  if (!tokenizer) throw new Error("no tokenizer");

  const split = splitDocument({
    tree: renderDocumentTree(document),
    tokenizer,
    maxTokens: source.maxChunkSize,
  });
  if (split.kind !== "split") throw new Error(split.kind);

  return split.chunks.map(({ chunkIndex, chunkHash, text }) => ({
    chunkIndex,
    chunkHash,
    text,
  }));
}

/** The document's chunks in Qdrant, by chunk index. */
async function storedChunks(documentId: string) {
  const chunks = [];
  for await (const { payload } of readChunkPoints({
    dataSource,
    filter: { documentId },
    withVectors: false,
  })) {
    chunks.push(payload);
  }

  return chunks.sort((a, b) => a.chunkIndex - b.chunkIndex);
}

async function storedChunkTexts(documentId: string) {
  return (await storedChunks(documentId)).map(
    ({ chunkIndex, chunkHash, text }) => ({ chunkIndex, chunkHash, text }),
  );
}

async function latestRevision(documentId: string): Promise<DocumentRevision> {
  const revision = await findLatestRevision({
    dataSourceId: dataSource.id,
    documentId,
  });
  if (!revision) throw new Error(`${documentId} has no latest revision`);

  return revision;
}

/** Every revision of the document, oldest first, with its status. */
async function revisionStatuses(documentId: string): Promise<string[]> {
  const rows = await getDb()`
    SELECT status FROM documents
    WHERE data_source_id = ${dataSource.id} AND document_id = ${documentId}
    ORDER BY id
  `;

  return rows.map((row: { status: string }) => row.status);
}

/** The revision an upsert left latest; throws for an upsert that wrote nothing. */
function revisionOf(result: UpsertResult): DocumentRevision {
  if (!("revision" in result))
    throw new Error(`Nothing written: ${result.kind}`);

  return result.revision;
}

/** Records `revision` again as the latest, as if a later write never reached Postgres. */
async function restoreRevision(revision: DocumentRevision) {
  const restored: NewDocumentRevision = {
    dataSourceId: revision.dataSourceId,
    documentId: revision.documentId,
    title: revision.title,
    mimeType: revision.mimeType,
    parents: revision.parents,
    tags: revision.tags,
    sourceUpdatedAt: revision.sourceUpdatedAt,
    contentHash: revision.contentHash,
    metadataHash: revision.metadataHash,
    s3Etag: revision.s3Etag,
    textSize: revision.textSize,
    chunkCount: revision.chunkCount,
  };

  await recordRevision(restored);
}

describe("upsertDocument", () => {
  test("a new document's chunks are the splitter's, and its row counts them", async () => {
    const documentId = "runbooks/create.md";
    // The first paragraph twice: one chunk text, embedded once.
    const document = documentOf(documentId, {
      paragraphs: [paragraphs[0], paragraphs[1], paragraphs[0]],
    });

    const result = await upsertDocument({ dataSource: smallChunks, document });

    if (result.kind !== "created") {
      throw new Error(result.kind);
    }
    const expected = expectedChunks(smallChunks, document);
    expect(expected).toHaveLength(3);
    expect(await storedChunkTexts(documentId)).toEqual(expected);

    const payload = (await storedChunks(documentId))[0];
    expect(payload.parents).toEqual([documentId, "runbooks/", dataSource.name]);
    expect(payload.tags).toEqual(["runbook"]);
    expect(payload.sourceUpdatedAt).toEqual(document.sourceUpdatedAt);

    expect(result.revision).toMatchObject({ status: "latest", chunkCount: 3 });
    expect(await latestRevision(documentId)).toEqual(result.revision);
    expect(openAi.takeReceived()).toEqual([expected[0].text, expected[1].text]);
    expect(result.embeddedChunks).toBe(2);
  });

  test("the same document again changes nothing and embeds nothing", async () => {
    const documentId = "runbooks/same.md";
    const document = documentOf(documentId);

    const first = await upsertDocument({ dataSource: smallChunks, document });
    openAi.takeReceived();

    const again = await upsertDocument({ dataSource: smallChunks, document });

    expect(again).toEqual({ kind: "unchanged", revision: revisionOf(first) });
    expect(openAi.takeReceived()).toEqual([]);
    expect(await revisionStatuses(documentId)).toEqual(["latest"]);
  });

  test("new tags and update time update the chunks in place, without embedding", async () => {
    const documentId = "runbooks/metadata.md";

    const first = await upsertDocument({
      dataSource: smallChunks,
      document: documentOf(documentId),
    });

    if (first.kind !== "created") {
      throw new Error(first.kind);
    }
    openAi.takeReceived();

    const updatedAt = new Date("2026-12-05T08:30:00Z");

    const result = await upsertDocument({
      dataSource: smallChunks,
      document: documentOf(documentId, {
        tags: ["runbook", "database"],
        sourceUpdatedAt: updatedAt,
      }),
    });

    if (result.kind !== "metadata-updated") {
      throw new Error(result.kind);
    }

    expect(openAi.takeReceived()).toEqual([]);

    for (const chunk of await storedChunks(documentId)) {
      expect(chunk.tags).toEqual(["runbook", "database"]);
      expect(chunk.sourceUpdatedAt).toEqual(updatedAt);
    }

    expect(result.revision.id).not.toBe(revisionOf(first).id);
    expect(result.revision).toMatchObject({
      contentHash: revisionOf(first).contentHash,
      chunkCount: revisionOf(first).chunkCount,
      tags: ["runbook", "database"],
    });

    expect(await revisionStatuses(documentId)).toEqual([
      "superseded",
      "latest",
    ]);
  });

  test("an edit embeds only the chunks it changes, and a shorter text leaves no stale chunk", async () => {
    const documentId = "runbooks/edit.md";
    await upsertDocument({
      dataSource: smallChunks,
      document: documentOf(documentId),
    });
    openAi.takeReceived();

    const edited = [...paragraphs];
    edited[1] =
      "Before promoting, check on the replication dashboard that the replica lag stays low, and pause each writer so that the switch loses no committed transaction at all.";
    const editedDocument = documentOf(documentId, { paragraphs: edited });
    const result = await upsertDocument({
      dataSource: smallChunks,
      document: editedDocument,
    });

    if (result.kind !== "updated") {
      throw new Error(result.kind);
    }

    const expected = expectedChunks(smallChunks, editedDocument);

    expect(openAi.takeReceived()).toEqual([expected[1].text]);
    expect(result.embeddedChunks + result.reusedChunks).toBe(expected.length);
    expect(await storedChunkTexts(documentId)).toEqual(expected);

    const shortened = documentOf(documentId, {
      paragraphs: edited.slice(0, 2),
    });

    const shorter = await upsertDocument({
      dataSource: smallChunks,
      document: shortened,
    });

    if (shorter.kind !== "updated") {
      throw new Error(shorter.kind);
    }

    expect(openAi.takeReceived()).toEqual([]);
    expect(shorter.revision.chunkCount).toBe(2);

    expect(await storedChunkTexts(documentId)).toEqual(
      expectedChunks(smallChunks, shortened),
    );
  });

  test("a new title embeds every chunk again, as each chunk's text holds it", async () => {
    const documentId = "runbooks/title.md";
    await upsertDocument({
      dataSource: smallChunks,
      document: documentOf(documentId),
    });
    openAi.takeReceived();

    const renamed = documentOf(documentId, { title: "Promoting the replica" });
    const result = await upsertDocument({
      dataSource: smallChunks,
      document: renamed,
    });

    if (result.kind !== "updated") {
      throw new Error(result.kind);
    }

    expect(result.reusedChunks).toBe(0);
    expect(openAi.takeReceived()).toHaveLength(paragraphs.length);

    expect(await storedChunkTexts(documentId)).toEqual(
      expectedChunks(smallChunks, renamed),
    );
  });

  test("text over 5 MB and headings that fill a chunk write nothing", async () => {
    const documentId = "runbooks/refused.md";

    const first = await upsertDocument({
      dataSource: smallChunks,
      document: documentOf(documentId),
    });

    const chunksBefore = await storedChunkTexts(documentId);
    openAi.takeReceived();

    const huge = await upsertDocument({
      dataSource: smallChunks,
      document: documentOf(documentId, {
        paragraphs: ["word ".repeat(1.1 * 1024 * 1024)],
      }),
    });

    // A long heading is cut to an eighth of the chunk; four nested ones
    // with the title still take half of it.
    const longHeading = documentOf(documentId);
    longHeading.content = ["a", "b", "c", "d"].reduceRight(
      (inner, letter) => ({
        prefix: `## ${`${letter} `.repeat(20)}\n`,
        content: null,
        sections: [inner],
      }),
      longHeading.content,
    );

    const headings = await upsertDocument({
      dataSource: smallChunks,
      document: longHeading,
    });

    expect(huge.kind).toBe("too-large");
    expect(headings.kind).toBe("headings-too-long");
    expect(openAi.takeReceived()).toEqual([]);

    expect(await latestRevision(documentId)).toEqual(revisionOf(first));
    expect(await storedChunkTexts(documentId)).toEqual(chunksBefore);
  });

  test("a title or tag over 512 characters is cut, never through an emoji", async () => {
    const documentId = "runbooks/long-title.md";
    // The emoji's two UTF-16 halves sit at positions 512 and 513.
    const title = `${"t".repeat(511)}😀 and more`;

    const result = await upsertDocument({
      dataSource: smallChunks,
      document: documentOf(documentId, { title, tags: ["x".repeat(600)] }),
    });

    if (result.kind !== "created") throw new Error(result.kind);
    expect(result.revision.title).toBe("t".repeat(511));
    expect(result.revision.tags).toEqual(["x".repeat(512)]);
    expect((await storedChunks(documentId))[0].tags).toEqual(["x".repeat(512)]);
  });
});

describe("upsertDocument after a crash between the stores", () => {
  test("chunks written without their row: the row is recorded, nothing embedded again", async () => {
    const documentId = "crash/points-without-row.md";

    const first = await upsertDocument({
      dataSource: smallChunks,
      document: documentOf(documentId),
    });

    const edited = documentOf(documentId, {
      paragraphs: [
        ...paragraphs.slice(0, 3),
        "A new closing paragraph that replaces the summary step, asking the team to review the failover runbook together during the next weekly operations meeting.",
      ],
    });

    await upsertDocument({ dataSource: smallChunks, document: edited });
    // Postgres back to the first revision: Qdrant is ahead of it.
    await restoreRevision(revisionOf(first));
    openAi.takeReceived();

    const result = await upsertDocument({
      dataSource: smallChunks,
      document: edited,
    });

    if (result.kind !== "updated") {
      throw new Error(result.kind);
    }

    expect(result.embeddedChunks).toBe(0);
    expect(openAi.takeReceived()).toEqual([]);

    expect((await latestRevision(documentId)).contentHash).not.toBe(
      revisionOf(first).contentHash,
    );
    expect(await storedChunkTexts(documentId)).toEqual(
      expectedChunks(smallChunks, edited),
    );
  });

  test("chunks deleted under a latest row are written again", async () => {
    const documentId = "crash/row-without-points.md";
    const document = documentOf(documentId);

    await upsertDocument({ dataSource: smallChunks, document });
    await deleteChunkPoints({ dataSource, filter: { documentId } });

    const result = await upsertDocument({ dataSource: smallChunks, document });

    expect(result.kind).toBe("updated");
    expect(await storedChunkTexts(documentId)).toEqual(
      expectedChunks(smallChunks, document),
    );
    expect((await latestRevision(documentId)).chunkCount).toBe(
      paragraphs.length,
    );
  });

  test("a payload updated without its row: the row is recorded, or the payload undone", async () => {
    const documentId = "crash/payload-without-row.md";
    const original = documentOf(documentId);
    const retagged = documentOf(documentId, { tags: ["database"] });

    await upsertDocument({ dataSource: smallChunks, document: original });
    await updateChunkMetadata({
      dataSource,
      filter: { documentId },
      metadata: { tags: ["database"] },
    });
    openAi.takeReceived();

    // The same change arrives again: only the row was missing.
    const redone = await upsertDocument({
      dataSource: smallChunks,
      document: retagged,
    });

    expect(redone.kind).toBe("metadata-updated");
    expect((await latestRevision(documentId)).tags).toEqual(["database"]);

    // The file went back to its old tags: the payload follows the row.
    await updateChunkMetadata({
      dataSource,
      filter: { documentId },
      metadata: { tags: ["stale"] },
    });

    const undone = await upsertDocument({
      dataSource: smallChunks,
      document: retagged,
    });

    expect(undone.kind).toBe("unchanged");
    for (const chunk of await storedChunks(documentId)) {
      expect(chunk.tags).toEqual(["database"]);
    }
    expect(openAi.takeReceived()).toEqual([]);
  });

  test("chunks of a new chunk size written under the old count: the row is recorded again", async () => {
    const documentId = "crash/new-chunk-size.md";
    const document = documentOf(documentId);
    const bigChunks = { ...dataSource, maxChunkSize: 512 };

    const before = await upsertDocument({ dataSource: bigChunks, document });
    expect(revisionOf(before).chunkCount).toBe(1);

    await upsertDocument({ dataSource: smallChunks, document });
    // Postgres back to the one-chunk row: Qdrant holds the re-split.
    await restoreRevision(revisionOf(before));
    openAi.takeReceived();

    const result = await upsertDocument({ dataSource: smallChunks, document });

    expect(result.kind).toBe("metadata-updated");
    expect(openAi.takeReceived()).toEqual([]);

    expect((await latestRevision(documentId)).chunkCount).toBe(
      paragraphs.length,
    );
  });

  test("stray points of the document are removed, the right chunks kept", async () => {
    const documentId = "crash/stray-points.md";
    const document = documentOf(documentId);

    await upsertDocument({ dataSource: smallChunks, document });
    await writeChunkPoints({
      dataSource,
      points: [99, 100].map((chunkIndex) => ({
        vector: new Array<number>(1536).fill(0.01),
        payload: {
          documentId,
          parents: [documentId, "crash/", dataSource.name],
          tags: [],
          sourceUpdatedAt: new Date(),
          chunkIndex,
          chunkHash: `stray-${chunkIndex}`,
          text: "stray",
        },
      })),
    });
    openAi.takeReceived();

    const result = await upsertDocument({ dataSource: smallChunks, document });

    if (result.kind !== "updated") throw new Error(result.kind);
    expect(result.embeddedChunks).toBe(0);
    expect(await storedChunkTexts(documentId)).toEqual(
      expectedChunks(smallChunks, document),
    );
  });
});

describe("deleteDocument", () => {
  test("removes the chunks and keeps the row as deleted, once", async () => {
    const documentId = "runbooks/deleted.md";
    const created = await upsertDocument({
      dataSource: smallChunks,
      document: documentOf(documentId),
    });

    const deleted = await deleteDocument({ dataSource, documentId });
    const again = await deleteDocument({ dataSource, documentId });

    if (deleted.kind !== "deleted") throw new Error(deleted.kind);
    expect(deleted.revision.id).toBe(revisionOf(created).id);
    expect(deleted.revision.status).toBe("deleted");
    expect(again.kind).toBe("not-found");
    expect(await storedChunks(documentId)).toEqual([]);
    expect(
      await findLatestRevision({ dataSourceId: dataSource.id, documentId }),
    ).toBeNull();
    expect(await revisionStatuses(documentId)).toEqual(["deleted"]);
  });

  test("removes stray points of a document that has no row", async () => {
    const documentId = "runbooks/ghost.md";
    await writeChunkPoints({
      dataSource,
      points: [
        {
          vector: new Array<number>(1536).fill(0.01),
          payload: {
            documentId,
            parents: [documentId, "runbooks/", dataSource.name],
            tags: [],
            sourceUpdatedAt: new Date(),
            chunkIndex: 0,
            chunkHash: "ghost",
            text: "ghost",
          },
        },
      ],
    });

    const result = await deleteDocument({ dataSource, documentId });

    expect(result.kind).toBe("not-found");
    expect(await storedChunks(documentId)).toEqual([]);
  });
});
