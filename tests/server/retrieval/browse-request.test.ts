import { describe, expect, test } from "bun:test";
import { runBrowse } from "@/server/retrieval";

// No database: every request here is refused before a data source is looked
// up, which a lookup would fail on without Postgres running.

describe("runBrowse", () => {
  test("invalid parameters are refused before any data source is looked up", async () => {
    const manyNames = Array.from(
      { length: 101 },
      (_, i) => `dataSource=s${i}`,
    ).join("&");
    const manyTags = Array.from({ length: 101 }, (_, i) => `t${i}`).join(",");
    const queries = [
      "",
      manyNames,
      "dataSource=ops&limit=0",
      "dataSource=ops&limit=1001",
      "dataSource=ops&limit=2.5",
      "dataSource=ops&limit=ten",
      "dataSource=ops&folder=runbooks",
      "dataSource=ops&folder=/runbooks/",
      "dataSource=ops&under=runbooks",
      "dataSource=ops&tags=,",
      `dataSource=ops&title=${"a".repeat(201)}`,
      `dataSource=ops&tags=${manyTags}`,
      `dataSource=ops&folder=${"a".repeat(1024)}/`,
      `dataSource=${"a".repeat(1025)}`,
      "dataSource=ops&folder=runbooks/&title=failover",
      "dataSource=ops&after=runbooks/a.md&tags=incident",
      "dataSource=ops&dataSource=docs",
    ];

    for (const query of queries) {
      const outcome = await runBrowse(new URLSearchParams(query));
      expect(outcome.kind).toBe("invalid");
    }
  });
});
