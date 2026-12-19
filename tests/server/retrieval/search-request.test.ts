import { describe, expect, test } from "bun:test";
import { parseSearchRequest, runSearch } from "@/server/retrieval";

// No database: every request here is refused before a data source is looked
// up, which a lookup would fail on without Postgres running.

const valid = { query: "failover", dataSources: ["ops"] };

describe("parseSearchRequest", () => {
  test("a full body is read with its time bounds as dates", () => {
    expect(
      parseSearchRequest({
        query: "how do we fail over?",
        dataSources: ["ops", "docs"],
        topK: 5,
        filter: {
          parents: { in: ["runbooks/"], not: ["runbooks/old/"] },
          tags: { in: ["incident"] },
          sourceUpdatedAt: {
            gt: "2026-01-01T00:00Z",
            lte: "2026-06-30T12:30:15.5+02:00",
          },
        },
      }),
    ).toEqual({
      query: "how do we fail over?",
      dataSources: ["ops", "docs"],
      topK: 5,
      filter: {
        parents: { in: ["runbooks/"], not: ["runbooks/old/"] },
        tags: { in: ["incident"], not: undefined },
        sourceUpdatedAt: {
          gt: new Date("2026-01-01T00:00:00.000Z"),
          lte: new Date("2026-06-30T10:30:15.500Z"),
        },
      },
    });
  });

  test("each field of the wrong type is refused", () => {
    const bodies: unknown[] = [
      null,
      [],
      "failover",
      { dataSources: ["ops"] },
      { ...valid, query: 42 },
      { ...valid, dataSources: "ops" },
      { ...valid, dataSources: ["ops", 1] },
      { ...valid, topK: "5" },
      { ...valid, filter: [] },
      { ...valid, filter: { parents: ["runbooks/"] } },
      { ...valid, filter: { tags: { in: "incident" } } },
      { ...valid, filter: { tags: { not: [null] } } },
      { ...valid, filter: { sourceUpdatedAt: "2026-01-01T00:00Z" } },
    ];

    for (const body of bodies) {
      expect(parseSearchRequest(body)).toHaveProperty("invalid");
    }
  });

  test("a time bound must be a real time with a zone", () => {
    const times: unknown[] = [
      "2026-01-01T00:00",
      "2026-01-01",
      "2026-01-01 00:00Z",
      "2026-02-30T00:00Z",
      "2026-02-29T00:00Z",
      "2026-04-31T00:00+02:00",
      "2026-13-01T00:00Z",
      "2026-00-10T00:00Z",
      "2026-01-01T25:00Z",
      1767225600000,
    ];

    for (const time of times) {
      const parsed = parseSearchRequest({
        ...valid,
        filter: { sourceUpdatedAt: { gte: time } },
      });
      expect(parsed).toHaveProperty("invalid");
    }
  });

  test("a leap day is a real time", () => {
    const parsed = parseSearchRequest({
      ...valid,
      filter: { sourceUpdatedAt: { gte: "2028-02-29T00:00Z" } },
    });

    expect(parsed).not.toHaveProperty("invalid");
  });
});

describe("runSearch", () => {
  test("requests over a limit are refused before any data source is looked up", async () => {
    const manyNames = Array.from({ length: 101 }, (_, i) => `source-${i}`);
    const manyValues = Array.from({ length: 101 }, (_, i) => `tag-${i}`);
    const requests = [
      { ...valid, query: "" },
      { ...valid, query: "  \n " },
      { ...valid, query: "a".repeat(8_001) },
      { ...valid, dataSources: [] },
      { ...valid, dataSources: manyNames },
      { ...valid, filter: { parents: { in: manyValues } } },
      { ...valid, filter: { parents: { not: manyValues } } },
      { ...valid, filter: { tags: { in: manyValues } } },
      { ...valid, filter: { tags: { not: manyValues } } },
      { ...valid, topK: 0 },
      { ...valid, topK: 1.5 },
      { ...valid, topK: 1025 },
    ];

    for (const request of requests) {
      expect((await runSearch(request)).kind).toBe("invalid");
    }
  });
});
