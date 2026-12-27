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
import { documentInput } from "../../support/documents";
import { installFakeBucket } from "../../support/fake-bucket";
import { embeddingFailsMarker, fakeOpenAi } from "../../support/fake-openai";
import {
  createScratchDataSource,
  removeScratchDataSource,
} from "../../support/scratch";

// upsertDocument and deleteDocument against the real Postgres and Qdrant,
// with OpenAI and the bucket (processed copies) faked. Every test writes its
// own document ids in one shared scratch data source, so they don't depend
// on each other.

const bucket = installFakeBucket();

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
  changes: Partial<Omit<DocumentInput, "documentId" | "content">> & {
    paragraphs?: string[];
  } = {},
): DocumentInput {
  return documentInput(documentId, {
    title: "Database failover",
    tags: ["runbook"],
    paragraphs,
    ...changes,
  });
}

/**
 * The chunks a document of these paragraphs must have with 64-token chunks:
 * one per paragraph, in order, each starting with the title. Written out
 * rather than asked of the splitter, so a splitter bug can't hide here.
 */
function chunksOf(title: string, texts: string[]) {
  return texts.map((text, chunkIndex) => ({
    chunkIndex,
    text: `$title: ${title}\n${text}\n`,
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
  return (await storedChunks(documentId)).map(({ chunkIndex, text }) => ({
    chunkIndex,
    text,
  }));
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

/** The keys of the document's processed copies, sorted. */
function processedKeys(documentId: string): string[] {
  return bucket.keys(`processed/${dataSource.uid}/${documentId}/`);
}

/** The key of the processed copy a revision names. */
function processedKeyOf(revision: DocumentRevision): string {
  return `processed/${dataSource.uid}/${revision.documentId}/${revision.contentHash}.json`;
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
  test("a new document gets one chunk per paragraph under its title, and a row counting them", async () => {
    const documentId = "runbooks/create.md";
    // The first paragraph twice: one chunk text, embedded once.
    const texts = [paragraphs[0], paragraphs[1], paragraphs[0]];
    const document = documentOf(documentId, { paragraphs: texts });

    const result = await upsertDocument({ dataSource: smallChunks, document });

    if (result.kind !== "created") {
      throw new Error(result.kind);
    }
    const expected = chunksOf("Database failover", texts);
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

    const chunks = await storedChunks(documentId);
    expect(chunks.map(({ tags }) => tags)).toEqual(
      paragraphs.map(() => ["runbook", "database"]),
    );
    expect(chunks.map(({ sourceUpdatedAt }) => sourceUpdatedAt)).toEqual(
      paragraphs.map(() => updatedAt),
    );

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

    const expected = chunksOf("Database failover", edited);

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
      chunksOf("Database failover", edited.slice(0, 2)),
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

    const expected = chunksOf("Promoting the replica", paragraphs);
    expect(result.reusedChunks).toBe(0);
    expect(openAi.takeReceived()).toEqual(expected.map(({ text }) => text));
    expect(await storedChunkTexts(documentId)).toEqual(expected);
  });

  test("text over 5 MB and headings that fill a chunk write nothing", async () => {
    const documentId = "runbooks/refused.md";

    const first = await upsertDocument({
      dataSource: smallChunks,
      document: documentOf(documentId),
    });

    const chunksBefore = await storedChunkTexts(documentId);
    openAi.takeReceived();

    // Starts with the fake's failure marker: if the cap let it through, the
    // first embedding request fails at once instead of embedding 5.5 MB.
    const huge = await upsertDocument({
      dataSource: smallChunks,
      document: documentOf(documentId, {
        paragraphs: [
          `${embeddingFailsMarker} ${"word ".repeat(1.1 * 1024 * 1024)}`,
        ],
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

  test("a title or tag over 512 characters is cut, never through an emoji, and a tag is kept on one line", async () => {
    const documentId = "runbooks/long-title.md";
    // The emoji's two UTF-16 halves sit at positions 512 and 513.
    const title = `${"t".repeat(511)}😀 and more`;

    const result = await upsertDocument({
      dataSource: smallChunks,
      document: documentOf(documentId, {
        title,
        tags: ["x".repeat(600), "customer:Acme \n  Corp "],
      }),
    });

    if (result.kind !== "created") throw new Error(result.kind);
    expect(result.revision.title).toBe("t".repeat(511));
    // On one line, as the tools show it: a filter needs the tag as shown.
    const tags = ["x".repeat(512), "customer:Acme Corp"];
    expect(result.revision.tags).toEqual(tags);
    expect((await storedChunks(documentId))[0].tags).toEqual(tags);
  });
});

describe("upsertDocument after a crash between the stores", () => {
  test("chunks written without their row: the row is recorded, nothing embedded again", async () => {
    const documentId = "crash/points-without-row.md";

    const first = await upsertDocument({
      dataSource: smallChunks,
      document: documentOf(documentId),
    });

    const editedParagraphs = [
      ...paragraphs.slice(0, 3),
      "A new closing paragraph that replaces the summary step, asking the team to review the failover runbook together during the next weekly operations meeting.",
    ];
    const edited = documentOf(documentId, { paragraphs: editedParagraphs });

    const written = await upsertDocument({
      dataSource: smallChunks,
      document: edited,
    });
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

    expect((await latestRevision(documentId)).contentHash).toBe(
      revisionOf(written).contentHash,
    );
    expect(await storedChunkTexts(documentId)).toEqual(
      chunksOf("Database failover", editedParagraphs),
    );
  });

  test("chunks deleted under a latest row are written again", async () => {
    const documentId = "crash/row-without-points.md";
    const document = documentOf(documentId);

    await upsertDocument({ dataSource: smallChunks, document });
    await deleteChunkPoints({ dataSource, filter: { documentId } });
    openAi.takeReceived();

    const result = await upsertDocument({ dataSource: smallChunks, document });

    // The vectors went with the chunks: every chunk is embedded again.
    const expected = chunksOf("Database failover", paragraphs);
    expect(result.kind).toBe("updated");
    expect(openAi.takeReceived()).toEqual(expected.map(({ text }) => text));
    expect(await storedChunkTexts(documentId)).toEqual(expected);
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

    // Another crashed update left other tags on the chunks, and the file
    // still matches the row: the chunks are put back in line with it.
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
    expect((await storedChunks(documentId)).map(({ tags }) => tags)).toEqual(
      paragraphs.map(() => ["database"]),
    );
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
      chunksOf("Database failover", paragraphs),
    );
  });

  test("stores the text the chunks were cut from, one copy per distinct text", async () => {
    const documentId = "runbooks/processed.md";
    const created = revisionOf(
      await upsertDocument({
        dataSource: smallChunks,
        document: documentOf(documentId),
      }),
    );

    const copy = JSON.parse(bucket.text(processedKeyOf(created)) ?? "null");
    const fullText =
      "$title: Database failover\n" +
      paragraphs.map((text) => `${text}\n`).join("");
    expect(copy.fullText).toBe(fullText);
    expect(copy.sections.prefix).toBe("$title: Database failover\n");
    expect(created.textSize).toBe(Buffer.byteLength(fullText, "utf8"));

    // New tags only: the new revision has the same text, so the same copy.
    const retagged = revisionOf(
      await upsertDocument({
        dataSource: smallChunks,
        document: documentOf(documentId, { tags: ["database"] }),
      }),
    );
    expect(processedKeyOf(retagged)).toBe(processedKeyOf(created));
    expect(processedKeys(documentId)).toEqual([processedKeyOf(created)]);

    // New text: a second copy, and the first stays for its revision.
    const edited = revisionOf(
      await upsertDocument({
        dataSource: smallChunks,
        document: documentOf(documentId, { paragraphs: paragraphs.slice(1) }),
      }),
    );
    expect(processedKeys(documentId)).toEqual(
      [processedKeyOf(created), processedKeyOf(edited)].sort(),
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

  test("removes every processed copy of the document, not those of a document in a folder named like it", async () => {
    const documentId = "runbooks/nested.md";
    const nestedId = `${documentId}/inside.md`;
    for (const texts of [paragraphs, paragraphs.slice(1)]) {
      await upsertDocument({
        dataSource: smallChunks,
        document: documentOf(documentId, { paragraphs: texts }),
      });
    }
    const nested = revisionOf(
      await upsertDocument({
        dataSource: smallChunks,
        document: documentOf(nestedId),
      }),
    );
    expect(processedKeys(documentId)).toHaveLength(3);

    await deleteDocument({ dataSource, documentId });

    expect(processedKeys(documentId)).toEqual([processedKeyOf(nested)]);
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
