import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { POST } from "@/app/api/search/route";
import { setEnv } from "../../../support/env";

// The body checks the route makes before searching. No database: none of
// these requests gets as far as looking up a data source.

const token = "t".repeat(40);
const originalToken = process.env.DAPHNE_API_TOKEN;
const maxBodyBytes = 64 * 1024;

function searchRequest(
  body: BodyInit,
  headers: Record<string, string> = {},
): Request {
  return new Request("http://localhost/api/search", {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, ...headers },
    body,
  });
}

/** A body that never ends, counting the bytes read from it. */
function endlessBody() {
  const read = { bytes: 0 };
  const stream = new ReadableStream<Uint8Array>({
    pull(controller) {
      const piece = new Uint8Array(4096).fill(0x20);
      read.bytes += piece.byteLength;
      controller.enqueue(piece);
    },
  });

  return { stream, read };
}

describe("POST /api/search", () => {
  beforeAll(() => {
    setEnv("DAPHNE_API_TOKEN", token);
  });

  afterAll(() => {
    setEnv("DAPHNE_API_TOKEN", originalToken);
  });

  test("a body declared over 64 KB is refused without reading it", async () => {
    const { stream, read } = endlessBody();
    const response = await POST(
      searchRequest(stream, { "content-length": String(maxBodyBytes + 1) }),
    );

    expect(response.status).toBe(413);
    expect(read.bytes).toBeLessThanOrEqual(maxBodyBytes);
  });

  test("an undeclared body is refused once it passes 64 KB", async () => {
    const { stream, read } = endlessBody();
    const response = await POST(searchRequest(stream));

    expect(response.status).toBe(413);
    expect(read.bytes).toBeLessThan(maxBodyBytes * 2);
  });

  test("a body that isn't a valid search request is a bad request", async () => {
    const bodies = [
      "{ not json",
      "",
      JSON.stringify({ query: "failover" }),
      JSON.stringify({ query: "failover", dataSources: [], topK: 5 }),
    ];

    for (const body of bodies) {
      const response = await POST(searchRequest(body));
      expect(response.status).toBe(400);
      expect(response.headers.get("cache-control")).toBe("no-store");
      expect(await response.json()).toEqual({ error: expect.any(String) });
    }
  });
});
