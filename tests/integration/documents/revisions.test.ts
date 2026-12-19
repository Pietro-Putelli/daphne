import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import {
  createDataSource,
  findLatestRevision,
  listLatestRevisions,
  recordRevision,
  type DataSource,
  type NewDocumentRevision,
} from "@/server/documents";
import { getDb } from "@/server/db";

// Runs against the real database, which `bun run db:migrate` must have set up.
// Each run uses its own data source and deletes it afterwards.
let dataSource: DataSource;

beforeAll(async () => {
  dataSource = await createDataSource({
    name: `test-${crypto.randomUUID()}`,
    embeddingModel: "text-embedding-3-large",
  });
});

afterAll(async () => {
  const db = getDb();
  await db`DELETE FROM documents WHERE data_source_id = ${dataSource.id}`;
  await db`DELETE FROM data_sources WHERE id = ${dataSource.id}`;
});

function revisionOf(
  documentId: string,
  changes: Partial<NewDocumentRevision> = {},
): NewDocumentRevision {
  return {
    dataSourceId: dataSource.id,
    documentId,
    title: documentId,
    mimeType: "text/markdown",
    parents: [documentId, dataSource.name],
    tags: [],
    sourceUpdatedAt: new Date("2026-12-01T00:00:00Z"),
    contentHash: "content",
    metadataHash: "metadata",
    s3Etag: "etag",
    textSize: 10,
    chunkCount: 1,
    ...changes,
  };
}

async function statusOf(id: number): Promise<string> {
  const [row] = await getDb()`SELECT status FROM documents WHERE id = ${id}`;
  return row.status;
}

describe("recordRevision", () => {
  test("a new revision becomes the latest and supersedes the previous one", async () => {
    const first = await recordRevision(revisionOf("guide.md"));
    const second = await recordRevision(
      revisionOf("guide.md", { contentHash: "changed" }),
    );

    const latest = await findLatestRevision({
      dataSourceId: dataSource.id,
      documentId: "guide.md",
    });
    expect(latest?.id).toBe(second.id);
    expect(latest?.contentHash).toBe("changed");
    // The old row stays, so citations of it still resolve.
    expect(await statusOf(first.id)).toBe("superseded");
  });

  test("two writers at once never leave two latest revisions", async () => {
    const results = await Promise.allSettled([
      recordRevision(revisionOf("race.md", { contentHash: "a" })),
      recordRevision(revisionOf("race.md", { contentHash: "b" })),
    ]);

    const latest = (await listLatestRevisions(dataSource.id)).filter(
      (revision) => revision.documentId === "race.md",
    );
    expect(latest).toHaveLength(1);

    // Either both ran one after the other, or the second failed; never both latest.
    const written = results.flatMap((result) =>
      result.status === "fulfilled" ? [result.value.id] : [],
    );
    expect(written).toContain(latest[0].id);
  });

  test("a revision whose parents don't start with its own id is rejected, changing nothing", async () => {
    const current = await recordRevision(revisionOf("runbook.md"));

    await expect(
      recordRevision(revisionOf("runbook.md", { parents: ["other.md"] })),
    ).rejects.toThrow();

    const latest = await findLatestRevision({
      dataSourceId: dataSource.id,
      documentId: "runbook.md",
    });
    expect(latest?.id).toBe(current.id);
  });
});
