import {
  afterAll,
  beforeAll,
  describe,
  expect,
  setDefaultTimeout,
  test,
} from "bun:test";
import path from "node:path";
import {
  countChunkPoints,
  deleteChunkPoints,
  findDataSource,
  findDocuments,
  findLatestRevision,
  listFolder,
  listLatestRevisions,
  readChunkPoints,
  searchDocuments,
  tokenizerFor,
  updateDataSourceSettings,
  writeChunkPoints,
  type DataSource,
} from "@/server/documents";
import {
  collectStats,
  reconcile,
  runIngest,
  type IngestReport,
} from "@/server/ingest";
import { deleteObject, getObject, putObject } from "@/server/storage";
import {
  ingestAndKillAfterFirstDocument,
  removeScratch,
  sampleDocs,
  scratchName,
  seed,
} from "./scratch";

// The whole pipeline against the real services: the S3 bucket (scratch
// prefixes only), Postgres, Qdrant, Tika and the OpenAI embeddings API (the
// sample documents only). Opt in with DAPHNE_E2E=1; it needs the services of
// compose.yaml running, migrations applied, `bun run qdrant:init`, and AWS
// and OpenAI credentials. The steps run in order and share state.
const enabled = process.env.DAPHNE_E2E === "1";
setDefaultTimeout(180_000);

const name = scratchName("main");
const killName = scratchName("kill");
let dataSource: DataSource;

/** One ingest of the main scratch data source. */
async function ingest(
  options: { force?: boolean } = {},
): Promise<IngestReport> {
  return runIngest({ dataSourceName: name, concurrency: 4, ...options });
}

function eventFor(report: IngestReport, documentId: string) {
  return report.events.find((event) => event.key === `${name}/${documentId}`);
}

describe.skipIf(!enabled)("ingest → search → browse → repair", () => {
  beforeAll(async () => {
    await seed({ name, dir: path.join(sampleDocs, "engineering-handbook") });
    await seed({
      name,
      dir: path.join(sampleDocs, "architecture-decisions"),
      prefix: "decisions/",
    });
  });

  afterAll(async () => {
    await removeScratch(name);
    await removeScratch(killName);
  });

  test("seed then ingest indexes every readable file", async () => {
    const report = await ingest();

    // 6 handbook files (Markdown, text, a PDF) and 3 decision records.
    expect(report.counts.created).toBe(9);
    // A hidden draft and an unsupported YAML file.
    expect(report.counts.skipped).toBe(2);
    // The scanned PDF has no text while OCR is off.
    expect(report.counts["not-parsed"]).toBe(1);
    expect(eventFor(report, "scans/whiteboard-notes.pdf")?.detail).toContain(
      "no text extracted",
    );
    expect(report.counts.failed).toBe(0);

    const found = await findDataSource(name);
    if (!found) throw new Error("ingest did not create the data source");
    dataSource = found;

    const [stats] = await collectStats({ dataSourceName: name });
    expect(stats.documents).toBe(9);
    expect(stats.documentsOutOfStep).toBe(0);
  });

  test("a second ingest changes nothing", async () => {
    const report = await ingest();
    expect(report.counts.unchanged).toBe(9);
    expect(report.counts.created + report.counts.updated).toBe(0);
  });

  test("search answers sample questions, within folders and tags", async () => {
    const [top] = await searchDocuments({
      query: "Why is Postgres the source of truth?",
      dataSources: [dataSource],
      topK: 3,
    });
    expect(top.documentId).toBe(
      "decisions/0001-postgres-is-the-source-of-truth.md",
    );

    const failover = await searchDocuments({
      query: "How do we promote the replica when the primary database fails?",
      dataSources: [dataSource],
      topK: 5,
      filter: { parents: { in: ["runbooks/"] } },
    });
    expect(failover.length).toBeGreaterThan(0);
    for (const hit of failover) expect(hit.documentId).toStartWith("runbooks/");
    expect(failover.map((hit) => hit.documentId)).toContain(
      "runbooks/incidents/database-failover.md",
    );

    // PDF chunks carry their page.
    const pdfHit = failover.find((hit) => hit.documentId.endsWith(".pdf"));
    expect(pdfHit?.text).toContain("$pdfPage: 1/2");

    const decisions = await searchDocuments({
      query: "database failover",
      dataSources: [dataSource],
      topK: 10,
      filter: { tags: { in: ["adr"] } },
    });
    expect(decisions.length).toBeGreaterThan(0);
    for (const hit of decisions) expect(hit.tags).toContain("adr");
  });

  test("browse lists folders and finds titles, typos included, and tags", async () => {
    const root = await listFolder({ dataSource });
    expect(root.folders).toEqual([
      "decisions/",
      "onboarding/",
      "runbooks/",
      "services/",
    ]);
    expect(root.documents.map((d) => d.documentId)).toEqual(["README.md"]);

    const runbooks = await listFolder({ dataSource, folder: "runbooks/" });
    expect(runbooks.folders).toEqual(["runbooks/incidents/"]);
    expect(runbooks.documents.map((d) => d.documentId)).toEqual([
      "runbooks/disaster-recovery.pdf",
    ]);

    for (const title of ["failover", "falover"]) {
      const found = await findDocuments({ dataSources: [dataSource], title });
      expect(found.map((d) => d.documentId)).toContain(
        "runbooks/incidents/database-failover.md",
      );
    }

    const tagged = await findDocuments({
      dataSources: [dataSource],
      tags: ["adr"],
    });
    expect(tagged.map((d) => d.documentId).sort()).toEqual([
      "decisions/0001-postgres-is-the-source-of-truth.md",
      "decisions/0002-use-qdrant-for-vector-search.md",
    ]);
  });

  test("editing one paragraph re-embeds only the chunks it touches", async () => {
    const key = `${name}/runbooks/incidents/database-failover.md`;
    const original = await getObject(key);
    if (!original?.body) throw new Error("seeded runbook missing");

    const edited =
      new TextDecoder().decode(original.body) +
      "\nAfter a failover, post the incident summary within one hour.\n";
    await putObject({ key, body: edited, contentType: "text/markdown" });

    const report = await ingest();
    expect(report.counts.updated).toBe(1);

    const detail = eventFor(
      report,
      "runbooks/incidents/database-failover.md",
    )?.detail;
    const match = detail?.match(
      /(\d+) chunk\(s\), (\d+) embedded, (\d+) reused/,
    );
    if (!match) throw new Error(`unexpected detail ${detail}`);

    const [chunks, embedded, reused] = match.slice(1).map(Number);
    expect(embedded).toBeGreaterThan(0);
    expect(reused).toBeGreaterThan(0);
    expect(embedded + reused).toBe(chunks);
    expect(report.counts.unchanged).toBe(8);
  });

  test("deleting a file removes it everywhere", async () => {
    const documentId = "onboarding/code-review.md";
    await deleteObject(`${name}/${documentId}`);

    const report = await ingest();
    expect(report.counts.deleted).toBe(1);
    expect(
      await findLatestRevision({ dataSourceId: dataSource.id, documentId }),
    ).toBeNull();
    expect(await countChunkPoints({ dataSource, filter: { documentId } })).toBe(
      0,
    );

    const hits = await searchDocuments({
      query: "Who reviews code and how fast?",
      dataSources: [dataSource],
      topK: 10,
    });
    expect(hits.map((hit) => hit.documentId)).not.toContain(documentId);

    const onboarding = await listFolder({ dataSource, folder: "onboarding/" });
    expect(onboarding.documents.map((d) => d.documentId)).toEqual([
      "onboarding/local-setup.md",
    ]);
  });

  test("an ingest killed midway converges when run again", async () => {
    await seed({
      name: killName,
      dir: path.join(sampleDocs, "engineering-handbook"),
    });
    await seed({
      name: killName,
      dir: path.join(sampleDocs, "architecture-decisions"),
      prefix: "decisions/",
    });

    const output = await ingestAndKillAfterFirstDocument(killName);
    expect(output).toContain("created: ");

    const killed = await findDataSource(killName);
    if (!killed)
      throw new Error("killed ingest did not create the data source");

    expect((await listLatestRevisions(killed.id)).length).toBeLessThan(9);

    const rerun = await runIngest({ dataSourceName: killName, concurrency: 4 });
    expect(rerun.counts.failed).toBe(0);

    const again = await runIngest({ dataSourceName: killName, concurrency: 4 });
    expect(again.counts.created + again.counts.updated).toBe(0);
    expect(again.counts.unchanged).toBe(9);

    const [stats] = await collectStats({ dataSourceName: killName });
    expect(stats.documents).toBe(9);
    expect(stats.documentsOutOfStep).toBe(0);
  });

  test("reconcile deletes orphans and rewrites documents missing chunks", async () => {
    await writeChunkPoints({
      dataSource,
      points: [0, 1].map((chunkIndex) => ({
        vector: Array(1536).fill(0.01),
        payload: {
          documentId: "ghost/orphan.md",
          parents: ["ghost/orphan.md", "ghost/", name],
          tags: [],
          sourceUpdatedAt: new Date(),
          chunkIndex,
          chunkHash: `orphan-${chunkIndex}`,
          text: "orphan",
        },
      })),
    });
    await deleteChunkPoints({
      dataSource,
      filter: { documentId: "README.md" },
    });

    const [broken] = await collectStats({ dataSourceName: name });
    expect(broken.documentsOutOfStep).toBe(2);

    const [report] = await reconcile({ dataSourceName: name });
    expect(report.orphansDeleted).toEqual(["ghost/orphan.md"]);
    expect(report.rewritten.map((event) => [event.key, event.outcome])).toEqual(
      [[`${name}/README.md`, "updated"]],
    );

    const [fixed] = await collectStats({ dataSourceName: name });
    expect(fixed.documentsOutOfStep).toBe(0);

    const [again] = await reconcile({ dataSourceName: name });
    expect(again.orphansDeleted).toEqual([]);
    expect(again.rewritten).toEqual([]);
  });

  test("a smaller chunk size, then rechunk, rebuilds the chunks", async () => {
    const [before] = await collectStats({ dataSourceName: name });

    const updated = await updateDataSourceSettings({ name, maxChunkSize: 128 });
    if (!updated) throw new Error("data source vanished");
    dataSource = updated;

    const report = await ingest({ force: true });
    expect(report.counts.failed).toBe(0);
    expect(report.counts.updated).toBeGreaterThan(0);

    const [after] = await collectStats({ dataSourceName: name });
    expect(after.chunksInPostgres).toBeGreaterThan(before.chunksInPostgres);
    expect(after.documentsOutOfStep).toBe(0);

    const tokenizer = tokenizerFor(dataSource.embeddingModel);
    if (!tokenizer) throw new Error("no tokenizer");

    for await (const point of readChunkPoints({
      dataSource,
      filter: {},
      withVectors: false,
    })) {
      // Token counts are summed per piece, so a whole chunk may be off by a
      // token or so (see splitDocument).
      expect(tokenizer.encode(point.payload.text).length).toBeLessThanOrEqual(
        130,
      );
    }

    const again = await ingest({ force: true });
    expect(again.counts.updated + again.counts.created).toBe(0);
  });
});
