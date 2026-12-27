import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import {
  deleteDocument,
  findDocuments,
  listFolder,
  upsertDocument,
  type DataSource,
  type DocumentRevision,
} from "@/server/documents";
import { qdrantUrl, tikaUrl } from "@/server/env";
import { documentInput } from "../../support/documents";
import { installFakeBucket } from "../../support/fake-bucket";
import { fakeOpenAi } from "../../support/fake-openai";
import {
  createScratchDataSource,
  removeScratchDataSource,
} from "../../support/scratch";

// listFolder and findDocuments against the real Postgres. Documents are
// written with upsertDocument, so the rows are the ones ingest makes; the
// fake OpenAI only lets those writes embed, and the fake bucket holds their
// processed copies.

installFakeBucket();

let openAi: ReturnType<typeof fakeOpenAi>;
const created: DataSource[] = [];

beforeAll(() => {
  openAi = fakeOpenAi({
    realOrigins: [
      qdrantUrl(process.env.QDRANT_URL),
      tikaUrl(process.env.TIKA_URL),
    ],
  });
});

afterAll(async () => {
  openAi.restore();
  for (const dataSource of created) {
    await removeScratchDataSource(dataSource.name);
  }
});

async function scratchDataSource(suffix: string): Promise<DataSource> {
  const dataSource = await createScratchDataSource(suffix);
  created.push(dataSource);

  return dataSource;
}

/** Writes each document, returning the revisions left latest. */
async function write(
  dataSource: DataSource,
  ...documents: Parameters<typeof documentInput>[]
): Promise<DocumentRevision[]> {
  const revisions = [];
  for (const [documentId, fields] of documents) {
    const result = await upsertDocument({
      dataSource,
      document: documentInput(documentId, fields),
    });
    if (!("revision" in result)) throw new Error(result.kind);

    revisions.push(result.revision);
  }

  return revisions;
}

function ids(documents: DocumentRevision[]): string[] {
  return documents.map((document) => document.documentId);
}

describe("listFolder", () => {
  let dataSource: DataSource;
  let failover: DocumentRevision;

  beforeAll(async () => {
    dataSource = await scratchDataSource("listing");
    const text = { paragraphs: ["Text."] };
    await write(
      dataSource,
      ["README.md", text],
      ["onboarding/setup.md", text],
      ["runbooks/disaster-recovery.md", text],
      ["runbooks/escalation.md", text],
      ["runbooks/old.md", text],
      ["runbooks/incidents/database-failover.md", text],
      ...["0001", "0002", "0003", "0004", "0005"].map(
        (name): Parameters<typeof documentInput> => [`logs/${name}.md`, text],
      ),
    );
    await deleteDocument({ dataSource, documentId: "runbooks/old.md" });
    // Two later revisions: the earlier ones are superseded.
    await write(dataSource, [
      "runbooks/incidents/database-failover.md",
      { paragraphs: ["Edited."] },
    ]);
    [failover] = await write(dataSource, [
      "runbooks/incidents/database-failover.md",
      { paragraphs: ["Edited again."] },
    ]);
  });

  test("the root lists its folders and its own documents", async () => {
    const root = await listFolder({ dataSource });

    expect(root.folders).toEqual(["logs/", "onboarding/", "runbooks/"]);
    expect(ids(root.documents)).toEqual(["README.md"]);
    expect(root.nextAfter).toBeNull();
  });

  test("a folder lists its subfolders on the first page only, and no deleted document", async () => {
    const first = await listFolder({
      dataSource,
      folder: "runbooks/",
      limit: 1,
    });
    const second = await listFolder({
      dataSource,
      folder: "runbooks/",
      limit: 1,
      after: first.nextAfter ?? undefined,
    });

    expect(first.folders).toEqual(["runbooks/incidents/"]);
    expect(ids(first.documents)).toEqual(["runbooks/disaster-recovery.md"]);
    expect(first.nextAfter).toBe("runbooks/disaster-recovery.md");
    expect(second.folders).toEqual([]);
    expect(ids(second.documents)).toEqual(["runbooks/escalation.md"]);
    expect(second.nextAfter).toBeNull();
  });

  test("a document rewritten twice is listed once, as its latest revision", async () => {
    const incidents = await listFolder({
      dataSource,
      folder: "runbooks/incidents/",
    });

    expect(incidents.documents).toEqual([failover]);
  });

  test("paging visits every document once, then ends", async () => {
    const pages = [];
    let after: string | undefined;
    do {
      const page = await listFolder({
        dataSource,
        folder: "logs/",
        limit: 2,
        after,
      });
      pages.push(ids(page.documents));
      after = page.nextAfter ?? undefined;
    } while (after !== undefined && pages.length < 10);

    expect(pages).toEqual([
      ["logs/0001.md", "logs/0002.md"],
      ["logs/0003.md", "logs/0004.md"],
      ["logs/0005.md"],
    ]);
  });
});

describe("findDocuments", () => {
  let ops: DataSource;
  let other: DataSource;

  beforeAll(async () => {
    ops = await scratchDataSource("ops");
    other = await scratchDataSource("other");
    const text = ["Text."];
    await write(
      ops,
      [
        "runbooks/incidents/database-failover.md",
        {
          title: "Database failover",
          tags: ["incident", "database"],
          paragraphs: text,
        },
      ],
      [
        "runbooks/cache-outage.md",
        { title: "Cache outage", tags: ["incident"], paragraphs: text },
      ],
      [
        "drills/falover-drill.md",
        { title: "Falover drill", tags: ["drill"], paragraphs: text },
      ],
      ["style/snake.md", { title: "snake_case naming", paragraphs: text }],
      ["style/plain.md", { title: "snakecase naming", paragraphs: text }],
      ["status/full.md", { title: "Done 100%", paragraphs: text }],
      ["status/almost.md", { title: "Done 100", paragraphs: text }],
    );
    await write(other, [
      "runbooks/checklist.md",
      { title: "Failover checklist", tags: ["incident"], paragraphs: text },
    ]);
  });

  test("a title matches by substring in any case, across data sources", async () => {
    const { documents: found } = await findDocuments({
      dataSources: [ops, other],
      title: "FAILOVER",
    });

    expect(ids(found.slice(0, 2)).sort()).toEqual([
      "runbooks/checklist.md",
      "runbooks/incidents/database-failover.md",
    ]);
    expect(ids(found.slice(2))).toEqual(["drills/falover-drill.md"]);
  });

  test("a title containing the query comes before one that only resembles it", async () => {
    const drills = await scratchDataSource("drills");
    const text = ["Text."];
    await write(
      drills,
      ["a.md", { title: "Firedrills log", paragraphs: text }],
      ["b.md", { title: "Dril plan", paragraphs: text }],
    );

    const { documents: found } = await findDocuments({
      dataSources: [drills],
      title: "drill",
    });

    // By spelling alone "Dril plan" is closer (0.67 against 0.5), but only
    // "Firedrills log" contains the query.
    expect(found.map((document) => document.title)).toEqual([
      "Firedrills log",
      "Dril plan",
    ]);
  });

  test("a one-letter typo still finds the title", async () => {
    const { documents: found } = await findDocuments({
      dataSources: [ops],
      title: "falover",
    });

    expect(ids(found)).toContain("runbooks/incidents/database-failover.md");
  });

  test("% and _ in a title query match themselves", async () => {
    const { documents: percent } = await findDocuments({
      dataSources: [ops],
      title: "%",
    });
    const { documents: underscore } = await findDocuments({
      dataSources: [ops],
      title: "_",
    });

    expect(ids(percent)).toEqual(["status/full.md"]);
    expect(ids(underscore)).toEqual(["style/snake.md"]);
  });

  test("tags match any of those given", async () => {
    const { documents: found } = await findDocuments({
      dataSources: [ops],
      tags: ["database", "drill"],
    });

    expect(ids(found).sort()).toEqual([
      "drills/falover-drill.md",
      "runbooks/incidents/database-failover.md",
    ]);
  });

  test("under a folder finds documents at any depth, by title without a title query", async () => {
    const { documents: found } = await findDocuments({
      dataSources: [ops],
      under: "runbooks/",
    });

    expect(ids(found)).toEqual([
      "runbooks/cache-outage.md",
      "runbooks/incidents/database-failover.md",
    ]);
  });

  test("limit caps the results", async () => {
    const { documents: found } = await findDocuments({
      dataSources: [ops],
      limit: 2,
    });

    expect(found.map((document) => document.title)).toEqual([
      "Cache outage",
      "Database failover",
    ]);
  });
});
