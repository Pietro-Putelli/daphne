import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  setDefaultTimeout,
  spyOn,
  test,
} from "bun:test";
import path from "node:path";
import {
  countChunkPoints,
  defaultEmbeddingModel,
  findDataSource,
  listLatestRevisions,
  maxDocumentTextBytes,
  upsertDocument,
  type DataSource,
  type DocumentRevision,
} from "@/server/documents";
import { qdrantUrl, tikaUrl } from "@/server/env";
import { runIngest, type AppRecord, type IngestEvent } from "@/server/ingest";
import { documentInput } from "../../support/documents";
import { embeddingFailsMarker, fakeOpenAi } from "../../support/fake-openai";
import {
  removeScratchDataSource,
  sampleDocs,
  scratchItName,
} from "../../support/scratch";
import { installFakeBucket } from "../../support/fake-bucket";

// One ingest pass at a time, against the real Postgres, Qdrant and Tika, with
// the bucket and OpenAI faked. Every test ingests its own data source folder,
// so the tests don't depend on each other.

setDefaultTimeout(30_000);

const bucket = installFakeBucket();
let openAi: ReturnType<typeof fakeOpenAi>;

/** Every data source folder the tests create, removed in `afterAll`. */
const names: string[] = [];

beforeAll(() => {
  openAi = fakeOpenAi({
    realOrigins: [
      qdrantUrl(process.env.QDRANT_URL),
      tikaUrl(process.env.TIKA_URL),
    ],
  });
});

beforeEach(() => {
  bucket.takeDownloads();
});

afterAll(async () => {
  openAi.restore();
  for (const name of names) await removeScratchDataSource(name);
});

function newFolder(suffix: string): string {
  const name = scratchItName(suffix);
  names.push(name);

  return name;
}

function ingest(name: string) {
  return runIngest({ dataSourceName: name, concurrency: 4 });
}

/** A Markdown file with one paragraph under its title. */
function markdown(title: string, text: string): string {
  return `# ${title}\n\n${text}\n`;
}

/** Compares events in any order: files are ingested concurrently. */
function expectEvents(events: IngestEvent[], expected: IngestEvent[]) {
  const byKey = (a: IngestEvent, b: IngestEvent) =>
    `${a.key} ${a.outcome}`.localeCompare(`${b.key} ${b.outcome}`);

  expect(events.toSorted(byKey)).toEqual(expected.toSorted(byKey));
}

/** A `created` event; its detail counts chunks, which other tests check. */
function created(key: string): IngestEvent {
  return { outcome: "created", key, detail: expect.any(String) };
}

async function dataSourceNamed(name: string): Promise<DataSource> {
  const dataSource = await findDataSource(name);
  if (!dataSource) throw new Error(`No data source ${name}.`);

  return dataSource;
}

async function latestOf(name: string): Promise<Map<string, DocumentRevision>> {
  const revisions = await listLatestRevisions((await dataSourceNamed(name)).id);

  return new Map(revisions.map((revision) => [revision.documentId, revision]));
}

describe("runIngest", () => {
  test("skips files that can't be documents, and makes data sources of folders with one that can", async () => {
    const docs = newFolder("docs");
    const config = newFolder("config");
    const rootKey = `sources/${scratchItName("root")}.md`;
    // The layout before sources/: outside it, so not a source file at all.
    const outsideKey = `${docs}/runbooks/outside.md`;
    bucket.put({ key: `sources/${docs}/runbooks/`, body: "" });
    bucket.put({
      key: `sources/${docs}/runbooks/failover.md`,
      body: markdown("Failover", "Promote the replica in the second zone."),
    });
    bucket.put({
      key: `sources/${docs}/.drafts/plan.md`,
      body: markdown("Plan", "x"),
    });
    bucket.put({ key: `sources/${docs}/runbooks/.notes.md`, body: "x" });
    bucket.put({ key: `sources/${docs}/runbooks//pager.md`, body: "x" });
    bucket.put({ key: `sources/${docs}/services/owners.yaml`, body: "a: b" });
    bucket.put({ key: `sources/${config}/settings.yaml`, body: "a: b" });
    bucket.put({ key: rootKey, body: "x" });
    bucket.put({ key: outsideKey, body: markdown("Outside", "x") });

    // The whole bucket: a key directly under sources/ is only listed then.
    // Data sources of other test files are gone by now, as files run one
    // after another.
    const report = await runIngest({ concurrency: 4 });
    bucket.remove(rootKey);
    bucket.remove(outsideKey);

    const ours = report.events.filter(
      ({ key }) =>
        key === rootKey ||
        key === outsideKey ||
        key.startsWith(`sources/${docs}/`) ||
        key.startsWith(`sources/${config}/`),
    );
    // The folder marker `runbooks/` is not a file, and a key outside
    // sources/ is not listed: neither is even skipped.
    expectEvents(ours, [
      {
        outcome: "skipped",
        key: rootKey,
        detail: "not inside a data source folder",
      },
      created(`sources/${docs}/runbooks/failover.md`),
      {
        outcome: "skipped",
        key: `sources/${docs}/.drafts/plan.md`,
        detail: "hidden file or folder",
      },
      {
        outcome: "skipped",
        key: `sources/${docs}/runbooks/.notes.md`,
        detail: "hidden file or folder",
      },
      {
        outcome: "skipped",
        key: `sources/${docs}/runbooks//pager.md`,
        detail: "invalid path",
      },
      {
        outcome: "skipped",
        key: `sources/${docs}/services/owners.yaml`,
        detail: "unsupported file type",
      },
      {
        outcome: "skipped",
        key: `sources/${config}/settings.yaml`,
        detail: "unsupported file type",
      },
    ]);
    expect(await findDataSource(docs)).toMatchObject({
      embeddingModel: defaultEmbeddingModel,
    });
    expect([...(await latestOf(docs)).keys()]).toEqual([
      "runbooks/failover.md",
    ]);
    // A folder with nothing readable is not a data source.
    expect(await findDataSource(config)).toBeNull();
  });

  test("downloads only files whose ETag or LastModified changed", async () => {
    const name = newFolder("changes");
    const firstUpload = new Date("2026-12-01T10:00:00Z");
    const body = markdown("Alpha", "Rotate the signing keys every quarter.");
    bucket.put({
      key: `sources/${name}/a.md`,
      body,
      lastModified: firstUpload,
    });
    bucket.put({
      key: `sources/${name}/b.md`,
      body: markdown("Beta", "Page the database owner first."),
      lastModified: firstUpload,
    });
    await ingest(name);
    bucket.takeDownloads();
    openAi.takeReceived();

    const again = await ingest(name);

    expect(again.events).toEqual([]);
    expect(again.counts.unchanged).toBe(2);
    expect(bucket.takeDownloads()).toEqual([]);

    // Same bytes, uploaded again later: only the update time changes.
    const touched = new Date("2026-12-02T10:00:00Z");
    bucket.put({ key: `sources/${name}/a.md`, body, lastModified: touched });

    const third = await ingest(name);

    expect(third.events).toEqual([
      { outcome: "metadata-updated", key: `sources/${name}/a.md` },
    ]);
    expect(third.counts.unchanged).toBe(1);
    expect(bucket.takeDownloads()).toEqual([`sources/${name}/a.md`]);
    expect(openAi.takeReceived()).toEqual([]);
    expect((await latestOf(name)).get("a.md")?.sourceUpdatedAt).toEqual(
      touched,
    );
  });

  test("a record is as recent as it says, and is read again only when its bytes change", async () => {
    const name = newFolder("records");
    const key = `sources/${name}/INT-4928.record.json`;
    const ticket: AppRecord = {
      title: "INT-4928: Badge readers return 500",
      author: "Maya Chen",
      createdAt: "2026-03-10T00:00:00Z",
      updatedAt: "2026-03-13T00:00:00Z",
      tags: ["status:in_progress"],
      body: "Two doors reject every badge.",
      messages: [],
    };
    const latest = async () =>
      (await latestOf(name)).get("INT-4928.record.json");

    bucket.put({ key, body: JSON.stringify(ticket) });
    await ingest(name);
    const first = await latest();
    bucket.takeDownloads();
    openAi.takeReceived();

    expect(first?.sourceUpdatedAt).toEqual(new Date("2026-03-13T00:00:00Z"));

    // The same bytes, uploaded again later.
    bucket.put({
      key,
      body: JSON.stringify(ticket),
      lastModified: new Date("2026-12-02T10:00:00Z"),
    });
    const sameBytes = await ingest(name);

    expect(sameBytes.events).toEqual([]);
    expect(sameBytes.counts.unchanged).toBe(1);
    expect(bucket.takeDownloads()).toEqual([]);

    // The ticket is closed: found by its new status, with nothing embedded.
    const closed = {
      ...ticket,
      updatedAt: "2026-03-14T09:30:00Z",
      tags: ["status:done"],
    };
    bucket.put({ key, body: JSON.stringify(closed) });
    const moved = await ingest(name);

    expect(moved.events).toEqual([{ outcome: "metadata-updated", key }]);
    expect(openAi.takeReceived()).toEqual([]);
    expect(await latest()).toMatchObject({
      tags: ["status:done"],
      sourceUpdatedAt: new Date("2026-03-14T09:30:00Z"),
    });

    // Other spacing: the same item in other bytes, so read only once more.
    bucket.put({ key, body: JSON.stringify(closed, null, 2) });
    await ingest(name);
    bucket.takeDownloads();
    const settled = await ingest(name);

    expect(settled.counts.unchanged).toBe(1);
    expect(bucket.takeDownloads()).toEqual([]);

    // Nobody knows when it changed: the upload time stands in.
    const uploaded = new Date("2026-12-03T10:00:00Z");
    bucket.put({
      key,
      body: JSON.stringify({ ...closed, updatedAt: null }),
      lastModified: uploaded,
    });
    await ingest(name);

    const undated = await latest();
    expect(undated?.sourceUpdatedAt).toEqual(uploaded);

    // Emptied: reported, and what was there stays searchable.
    bucket.put({ key, body: JSON.stringify({ ...closed, body: null }) });
    const emptied = await ingest(name);

    expect(emptied.counts["not-parsed"]).toBe(1);
    expect((await latest())?.id).toBe(undated?.id);
  });

  test("deletes documents whose file is gone or no longer readable, but not one the listing missed", async () => {
    const name = newFolder("deletions");
    for (const file of ["keep.md", "gone.md", "racing.md"]) {
      bucket.put({
        key: `sources/${name}/${file}`,
        body: markdown(file, `About ${file}.`),
      });
    }
    await ingest(name);

    // Documents under keys ingest now skips, as if an older version had
    // read them: one hidden, one of a type no longer read.
    const dataSource = await dataSourceNamed(name);
    for (const documentId of [".drafts/plan.md", "services/owners.yaml"]) {
      await upsertDocument({
        dataSource,
        document: documentInput(documentId, {
          paragraphs: [`About ${documentId}.`],
        }),
      });
      bucket.put({ key: `sources/${name}/${documentId}`, body: "x" });
    }
    bucket.remove(`sources/${name}/gone.md`);
    // Written while the listing ran: HEAD finds it.
    bucket.hideFromListing(`sources/${name}/racing.md`);

    const report = await ingest(name);

    expectEvents(report.events, [
      {
        outcome: "skipped",
        key: `sources/${name}/.drafts/plan.md`,
        detail: "hidden file or folder",
      },
      { outcome: "deleted", key: `sources/${name}/.drafts/plan.md` },
      {
        outcome: "skipped",
        key: `sources/${name}/services/owners.yaml`,
        detail: "unsupported file type",
      },
      { outcome: "deleted", key: `sources/${name}/services/owners.yaml` },
      { outcome: "deleted", key: `sources/${name}/gone.md` },
      {
        outcome: "skipped",
        key: `sources/${name}/racing.md`,
        detail: "created during the run",
      },
    ]);
    expect([...(await latestOf(name)).keys()]).toEqual([
      "keep.md",
      "racing.md",
    ]);
    for (const documentId of [
      "gone.md",
      ".drafts/plan.md",
      "services/owners.yaml",
    ]) {
      expect(
        await countChunkPoints({ dataSource, filter: { documentId } }),
      ).toBe(0);
    }
  });

  test("a file deleted or grown past the cap after the listing is left for the next pass", async () => {
    const name = newFolder("racing");
    const vanishing = `sources/${name}/vanishing.md`;
    const growing = `sources/${name}/growing.md`;
    bucket.put({
      key: vanishing,
      body: markdown("Vanishing", "First version."),
    });
    bucket.put({ key: growing, body: markdown("Growing", "First version.") });
    await ingest(name);
    const before = await latestOf(name);

    bucket.put({
      key: vanishing,
      body: markdown("Vanishing", "Second version."),
    });
    bucket.put({ key: growing, body: markdown("Growing", "Second version.") });
    const tooLarge = maxDocumentTextBytes + 1;
    bucket.beforeDownload(vanishing, () => bucket.remove(vanishing));
    bucket.beforeDownload(growing, () =>
      bucket.put({ key: growing, body: "x", sizeBytes: tooLarge }),
    );

    const report = await ingest(name);

    expectEvents(report.events, [
      { outcome: "skipped", key: vanishing, detail: "deleted during the run" },
      { outcome: "too-large", key: growing, detail: `${tooLarge} bytes` },
    ]);
    expect((await latestOf(name)).get("growing.md")?.id).toBe(
      before.get("growing.md")?.id,
    );

    const next = await ingest(name);

    // The grown file is still too large, now by its listed size.
    expectEvents(next.events, [
      { outcome: "deleted", key: vanishing },
      { outcome: "too-large", key: growing, detail: `${tooLarge} bytes` },
    ]);
  });

  test("files over the size cap of their type are not downloaded", async () => {
    const name = newFolder("sizes");
    const pdf = await Bun.file(
      path.join(
        sampleDocs,
        "engineering-handbook/runbooks/disaster-recovery.pdf",
      ),
    ).bytes();
    const overText = maxDocumentTextBytes + 1;
    const overPdf = 50 * 1024 * 1024 + 1;
    // The listed sizes are the fake's: the bodies stay small.
    bucket.put({
      key: `sources/${name}/big.md`,
      body: markdown("Big", "x"),
      sizeBytes: overText,
    });
    bucket.put({
      key: `sources/${name}/huge.pdf`,
      body: pdf,
      sizeBytes: overPdf,
    });
    // Over the text cap but under the PDF cap: a PDF's text is much smaller.
    bucket.put({
      key: `sources/${name}/mid.pdf`,
      body: pdf,
      sizeBytes: overText,
    });

    const report = await ingest(name);

    expectEvents(report.events, [
      {
        outcome: "too-large",
        key: `sources/${name}/big.md`,
        detail: `${overText} bytes`,
      },
      {
        outcome: "too-large",
        key: `sources/${name}/huge.pdf`,
        detail: `${overPdf} bytes`,
      },
      created(`sources/${name}/mid.pdf`),
    ]);
    expect(bucket.takeDownloads()).toEqual([`sources/${name}/mid.pdf`]);
  });

  test("files that can't be parsed say why, and a readable earlier version stays searchable", async () => {
    const name = newFolder("unparsed");
    const notes = `sources/${name}/notes.md`;
    bucket.put({
      key: notes,
      body: markdown("Notes", "Escalate after ten minutes."),
    });
    await ingest(name);
    const before = (await latestOf(name)).get("notes.md");

    bucket.put({
      key: notes,
      body: `---\ntitle: [unclosed\n---\n${markdown("Notes", "Escalate.")}`,
    });
    bucket.put({
      key: `sources/${name}/scan.pdf`,
      body: await Bun.file(
        path.join(
          sampleDocs,
          "engineering-handbook/scans/whiteboard-notes.pdf",
        ),
      ).bytes(),
    });

    const report = await ingest(name);

    // OCR is off by default, so the scan has no text.
    expectEvents(report.events, [
      {
        outcome: "not-parsed",
        key: notes,
        detail: "invalid front matter: YAML does not parse",
      },
      {
        outcome: "not-parsed",
        key: `sources/${name}/scan.pdf`,
        detail: "no text extracted (a scan? enable OCR for the data source)",
      },
    ]);
    const after = (await latestOf(name)).get("notes.md");
    expect(before).toBeDefined();
    expect(after?.id).toBe(before?.id);
    expect(
      await countChunkPoints({
        dataSource: await dataSourceNamed(name),
        filter: { documentId: "notes.md" },
      }),
    ).toBe(before?.chunkCount ?? -1);
  });

  test("a file that fails doesn't stop the others, and a failed download is retried", async () => {
    const name = newFolder("failures");
    const poison = `sources/${name}/poison.md`;
    const flaky = `sources/${name}/flaky.md`;
    bucket.put({
      key: poison,
      body: markdown("Poison", `Contains ${embeddingFailsMarker}.`),
    });
    bucket.put({
      key: flaky,
      body: markdown("Flaky", "Arrives on the second try."),
    });
    bucket.put({
      key: `sources/${name}/good.md`,
      body: markdown("Good", "Arrives at once."),
    });
    bucket.failNextDownload(flaky);
    // The retry waits a second first.
    const sleep = spyOn(Bun, "sleep").mockResolvedValue(undefined);

    let report;
    try {
      report = await ingest(name);
    } finally {
      sleep.mockRestore();
    }

    expectEvents(report.events, [
      {
        outcome: "failed",
        key: poison,
        detail: expect.stringContaining("Embedding failed"),
      },
      created(flaky),
      created(`sources/${name}/good.md`),
    ]);
    // The embedder already retried what it could: the file is not tried again.
    const downloads = bucket.takeDownloads();
    expect(downloads.filter((key) => key === poison)).toHaveLength(1);
    expect(downloads.filter((key) => key === flaky)).toHaveLength(2);
    expect([...(await latestOf(name)).keys()]).toEqual(["flaky.md", "good.md"]);
  });
});
