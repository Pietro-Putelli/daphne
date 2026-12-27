import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  spyOn,
  test,
} from "bun:test";
import {
  findDocuments,
  recordRevision,
  searchDocuments,
  upsertDocument,
  writeChunkPoints,
  type DataSource,
  type SearchFilter,
} from "@/server/documents";
import { qdrantUrl, tikaUrl } from "@/server/env";
import { runSearch } from "@/server/retrieval";
import { documentInput } from "../../support/documents";
import { installFakeBucket } from "../../support/fake-bucket";
import { fakeOpenAi } from "../../support/fake-openai";
import {
  createScratchDataSource,
  removeScratchDataSource,
} from "../../support/scratch";

// searchDocuments and runSearch against the real Postgres and Qdrant. The
// fake OpenAI gives texts sharing words close vectors, so which chunk a
// query finds best follows from the words it shares with it. The fake bucket
// holds the documents' processed copies.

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

beforeEach(() => {
  openAi.takeReceived();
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

async function write(
  dataSource: DataSource,
  ...documents: Parameters<typeof documentInput>[]
) {
  for (const [documentId, fields] of documents) {
    const result = await upsertDocument({
      dataSource,
      document: documentInput(documentId, fields),
    });
    if (result.kind !== "created") throw new Error(result.kind);
  }

  openAi.takeReceived();
}

function documentIds(hits: { documentId: string }[]): string[] {
  return hits.map((hit) => hit.documentId).sort();
}

describe("searchDocuments", () => {
  test("hits come best first, merged across data sources, at most topK", async () => {
    // Data source i holds the query's three words and one other word i
    // times: the more filler, the further from the query.
    const dataSources: DataSource[] = [];
    for (let i = 0; i < 20; i++) {
      const dataSource = await scratchDataSource("ranked");
      await write(dataSource, [
        "runbook.md",
        {
          paragraphs: [`failover replica promote ${"filler ".repeat(i)}`],
        },
      ]);
      dataSources.push(dataSource);
    }
    // Searched in reverse, so the order of the hits can't come from the
    // order of the data sources.
    const searched = [...dataSources].reverse();

    const hits = await searchDocuments({
      query: "failover replica promote",
      dataSources: searched,
      topK: 5,
    });

    expect(hits.map((hit) => hit.dataSource)).toEqual(
      dataSources.slice(0, 5).map((dataSource) => dataSource.name),
    );
    const scores = hits.map((hit) => hit.score);
    expect(scores).toEqual([...scores].sort((a, b) => b - a));
    expect(openAi.takeReceived()).toEqual(["failover replica promote"]);

    const all = await searchDocuments({
      query: "failover replica promote",
      dataSources: searched,
      topK: 100,
    });
    expect(all).toHaveLength(20);
  });

  test("filters keep only matching folders, tags and update times", async () => {
    const dataSource = await scratchDataSource("filters");
    await write(
      dataSource,
      [
        "runbooks/db/failover.md",
        {
          paragraphs: ["service failover"],
          tags: ["incident", "database"],
          sourceUpdatedAt: new Date("2026-01-01T00:00:00Z"),
        },
      ],
      [
        "runbooks/network.md",
        {
          paragraphs: ["service network"],
          tags: ["incident"],
          sourceUpdatedAt: new Date("2026-02-01T00:00:00Z"),
        },
      ],
      [
        "guides/setup.md",
        {
          paragraphs: ["service setup"],
          tags: ["guide"],
          sourceUpdatedAt: new Date("2026-03-01T00:00:00Z"),
        },
      ],
      [
        "README.md",
        {
          paragraphs: ["service overview"],
          sourceUpdatedAt: new Date("2026-04-01T00:00:00Z"),
        },
      ],
    );
    const february = new Date("2026-02-01T00:00:00Z");
    const march = new Date("2026-03-01T00:00:00Z");

    const cases: [SearchFilter, string[]][] = [
      [
        {},
        [
          "README.md",
          "guides/setup.md",
          "runbooks/db/failover.md",
          "runbooks/network.md",
        ],
      ],
      [
        { parents: { in: ["runbooks/"] } },
        ["runbooks/db/failover.md", "runbooks/network.md"],
      ],
      [{ parents: { in: ["runbooks/db/"] } }, ["runbooks/db/failover.md"]],
      [{ parents: { not: ["runbooks/"] } }, ["README.md", "guides/setup.md"]],
      [
        { tags: { in: ["incident"] } },
        ["runbooks/db/failover.md", "runbooks/network.md"],
      ],
      [
        { tags: { in: ["guide", "database"] } },
        ["guides/setup.md", "runbooks/db/failover.md"],
      ],
      [{ tags: { not: ["incident"] } }, ["README.md", "guides/setup.md"]],
      [
        { parents: { in: ["runbooks/"] }, tags: { not: ["database"] } },
        ["runbooks/network.md"],
      ],
      [{ sourceUpdatedAt: { gt: february } }, ["README.md", "guides/setup.md"]],
      [
        { sourceUpdatedAt: { gte: february } },
        ["README.md", "guides/setup.md", "runbooks/network.md"],
      ],
      [
        { sourceUpdatedAt: { lt: march } },
        ["runbooks/db/failover.md", "runbooks/network.md"],
      ],
      [
        { sourceUpdatedAt: { lte: march } },
        ["guides/setup.md", "runbooks/db/failover.md", "runbooks/network.md"],
      ],
      [{ sourceUpdatedAt: { gt: february, lte: march } }, ["guides/setup.md"]],
    ];

    for (const [filter, expected] of cases) {
      const hits = await searchDocuments({
        query: "service",
        dataSources: [dataSource],
        topK: 10,
        filter,
      });
      expect({ filter, found: documentIds(hits) }).toEqual({
        filter,
        found: expected,
      });
    }
  });

  test("tags of one kind are alternatives and tags of different kinds must all match, when browsing too", async () => {
    const dataSource = await scratchDataSource("kinds");
    await write(
      dataSource,
      [
        "INT-1.record.json",
        {
          paragraphs: ["badge readers"],
          tags: [
            "status:in_review",
            "priority:p1",
            "assignee:Liam Chen",
            "badge",
          ],
        },
      ],
      [
        "INT-2.record.json",
        {
          paragraphs: ["badge readers"],
          tags: ["status:done", "priority:p1", "door:main"],
        },
      ],
      [
        "INT-3.record.json",
        {
          paragraphs: ["badge readers"],
          tags: ["status:in_review", "priority:p2", "badge"],
        },
      ],
    );

    // `door` is no key of ours, so `door:main` is a label like `badge`.
    const cases: [tags: string[], found: string[]][] = [
      [["assignee:Liam Chen"], ["INT-1"]],
      [["priority:p1", "status:in_review"], ["INT-1"]],
      [
        ["status:in_review", "status:done"],
        ["INT-1", "INT-2", "INT-3"],
      ],
      [["badge", "priority:p2"], ["INT-3"]],
      [
        ["badge", "door:main"],
        ["INT-1", "INT-2", "INT-3"],
      ],
      [["badge", "door:main", "status:done"], ["INT-2"]],
      [["priority:p2", "status:done"], []],
    ];

    for (const [tags, ids] of cases) {
      const found = ids.map((id) => `${id}.record.json`);
      const hits = await searchDocuments({
        query: "badge readers",
        dataSources: [dataSource],
        topK: 10,
        filter: { tags: { in: tags } },
      });
      const browsed = await findDocuments({
        dataSources: [dataSource],
        tags,
        limit: 10,
      });

      expect({
        tags,
        searched: documentIds(hits),
        browsed: documentIds(browsed),
      }).toEqual({ tags, searched: found, browsed: found });
    }

    // `not` drops a document with any of its tags, whatever their kinds and
    // whatever `in` keeps.
    for (const filter of [
      { tags: { not: ["status:done", "priority:p2"] } },
      { tags: { in: ["badge"], not: ["priority:p2"] } },
    ]) {
      const kept = await searchDocuments({
        query: "badge readers",
        dataSources: [dataSource],
        topK: 10,
        filter,
      });
      expect(documentIds(kept)).toEqual(["INT-1.record.json"]);
    }
  });

  test("an empty `in` list finds nothing, without embedding the query", async () => {
    const dataSource = await scratchDataSource("empty");
    await write(dataSource, ["a.md", { paragraphs: ["service"], tags: ["x"] }]);

    for (const filter of [{ parents: { in: [] } }, { tags: { in: [] } }]) {
      const hits = await searchDocuments({
        query: "service",
        dataSources: [dataSource],
        topK: 10,
        filter,
      });
      expect(hits).toEqual([]);
    }

    expect(openAi.takeReceived()).toEqual([]);
  });

  test("a data source never returns another's chunks, even under the same document id", async () => {
    const mine = await scratchDataSource("mine");
    const theirs = await scratchDataSource("theirs");
    await write(mine, [
      "runbooks/failover.md",
      { paragraphs: ["service failover runbook, ours"] },
    ]);
    await write(theirs, [
      "runbooks/failover.md",
      { paragraphs: ["service failover runbook, theirs"] },
    ]);

    // Each side finds its own text and only that. The chunks must be told
    // apart by data source, not by document id: in search, and in the
    // second write, whose delete-then-write must leave the first alone.
    for (const [dataSource, text] of [
      [mine, "service failover runbook, ours"],
      [theirs, "service failover runbook, theirs"],
    ] as const) {
      const hits = await searchDocuments({
        query: "service failover runbook",
        dataSources: [dataSource],
        topK: 10,
      });

      expect(hits.map((hit) => hit.text)).toEqual([`$title: Notes\n${text}\n`]);
    }
  });

  test("chunks without a latest revision are skipped; hits carry the latest revision", async () => {
    const dataSource = await scratchDataSource("orphans");
    await write(dataSource, [
      "runbooks/failover.md",
      { title: "Failover", paragraphs: ["service failover"] },
    ]);
    // Two chunks of a document Postgres doesn't know.
    await writeChunkPoints({
      dataSource,
      points: [0, 1].map((chunkIndex) => ({
        vector: new Array<number>(1536).fill(1),
        payload: {
          documentId: "ghost.md",
          parents: ["ghost.md", dataSource.name],
          tags: [],
          sourceUpdatedAt: new Date(),
          chunkIndex,
          chunkHash: `ghost-${chunkIndex}`,
          text: "service failover",
        },
      })),
    });
    // A newer row than the chunks, as between the two steps of a metadata
    // update: the hit's title and tags must come from it, not the chunks.
    const renamed = await recordRevision({
      dataSourceId: dataSource.id,
      documentId: "runbooks/failover.md",
      title: "Failover, renamed",
      mimeType: "text/markdown",
      parents: ["runbooks/failover.md", "runbooks/", dataSource.name],
      tags: ["renamed"],
      sourceUpdatedAt: new Date("2026-12-02T10:00:00Z"),
      contentHash: "renamed",
      metadataHash: "renamed",
      s3Etag: '"etag-2"',
      textSize: 1,
      chunkCount: 1,
    });
    const warned = spyOn(console, "warn").mockImplementation(() => {});

    const hits = await searchDocuments({
      query: "service failover",
      dataSources: [dataSource],
      topK: 10,
    });

    const warnings = warned.mock.calls.map(([message]) => String(message));
    warned.mockRestore();
    expect(hits).toEqual([
      expect.objectContaining({
        documentId: "runbooks/failover.md",
        revisionId: renamed.id,
        title: "Failover, renamed",
        tags: ["renamed"],
        text: "$title: Failover\nservice failover\n",
      }),
    ]);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain("ghost.md");
  });
});

describe("runSearch", () => {
  test("unknown data sources are named back, and nothing is searched", async () => {
    const dataSource = await scratchDataSource("known");

    const outcome = await runSearch({
      query: "service",
      dataSources: [dataSource.name, "scratch-it-missing"],
    });

    expect(outcome).toEqual({
      kind: "unknown-data-sources",
      names: ["scratch-it-missing"],
    });
    expect(openAi.takeReceived()).toEqual([]);
  });

  test("topK defaults to 16, and a name repeated past the 100-name limit counts once", async () => {
    const dataSource = await scratchDataSource("many");
    await write(
      dataSource,
      ...Array.from(
        { length: 20 },
        (_, i): Parameters<typeof documentInput> => [
          `notes/${String(i).padStart(2, "0")}.md`,
          { paragraphs: [`service note ${i}`] },
        ],
      ),
    );

    // 101 copies are one data source: refused only if repeats were counted.
    const outcome = await runSearch({
      query: "service note",
      dataSources: new Array<string>(101).fill(dataSource.name),
    });

    if (outcome.kind !== "found") throw new Error(outcome.kind);
    expect(outcome.hits).toHaveLength(16);
  });

  test("a query within 8,000 characters but over the token limit is refused", async () => {
    const dataSource = await scratchDataSource("tokens");
    // Both 8,000 characters, the most allowed: "a " is 4,000 tokens, "ꙮ"
    // 24,000. Only the token count can tell them apart.
    const short = "a ".repeat(4_000);
    const long = "ꙮ".repeat(8_000);

    const accepted = await runSearch({
      query: short,
      dataSources: [dataSource.name],
    });
    openAi.takeReceived();
    const refused = await runSearch({
      query: long,
      dataSources: [dataSource.name],
    });

    expect(accepted.kind).toBe("found");
    expect(refused.kind).toBe("invalid");
    expect(openAi.takeReceived()).toEqual([]);
  });
});
