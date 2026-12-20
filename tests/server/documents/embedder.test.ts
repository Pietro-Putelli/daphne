import {
  afterEach,
  beforeEach,
  describe,
  expect,
  spyOn,
  test,
  type Mock,
} from "bun:test";
// Imported from inside the module: the documents module doesn't export the
// embedder, and its public callers need Postgres and Qdrant.
import { EmbeddingError, embedTexts } from "@/server/documents/embedder";
import { setEnv } from "../../support/env";
import { fakeFetch, type FetchAnswer } from "../../support/fake-fetch";

// The OpenAI embeddings API is faked by stubbing `fetch`; waits between
// attempts are skipped by stubbing `Bun.sleep`.

const model = "text-embedding-3-large";
const dimensions = 1536;
const apiKey = "sk-test-do-not-leak";
const originalKey = process.env.OPENAI_API_KEY;

let fetchMock: Mock<FetchAnswer>;
let restoreFetch: () => void;
let sleepMock: Mock<typeof Bun.sleep>;
let warnMock: Mock<typeof console.warn>;

/** A vector whose every value is `marker`, so a test can tell vectors apart. */
function vector(marker: number): number[] {
  return new Array<number>(dimensions).fill(marker);
}

/** The texts the request sent. */
function sentTexts(init: RequestInit | undefined): string[] {
  return JSON.parse(String(init?.body)).input;
}

/** OpenAI's answer for `texts`: each text's vector holds its position. */
function embeddingsFor(texts: string[], startMarker = 0): Response {
  const data = texts.map((_, index) => ({
    index,
    embedding: vector(startMarker + index),
  }));

  return Response.json({ data });
}

function openAiError(
  status: number,
  code: string | null,
  headers: Record<string, string> = {},
): Response {
  return Response.json(
    { error: { code, message: "details that must not be logged" } },
    { status, headers },
  );
}

function timeoutError(): DOMException {
  return new DOMException("The operation timed out.", "TimeoutError");
}

beforeEach(() => {
  setEnv("OPENAI_API_KEY", apiKey);
  ({ answer: fetchMock, restore: restoreFetch } = fakeFetch());
  sleepMock = spyOn(Bun, "sleep").mockResolvedValue(undefined);
  warnMock = spyOn(console, "warn").mockImplementation(() => {});
});

afterEach(() => {
  setEnv("OPENAI_API_KEY", originalKey);
  restoreFetch();
  sleepMock.mockRestore();
  warnMock.mockRestore();
});

describe("embedTexts", () => {
  test("vectors come back in input order, across batches, whatever order OpenAI answers in", async () => {
    let batchStart = 0;
    fetchMock.mockImplementation(async (init) => {
      const texts = sentTexts(init);
      const data = texts
        .map((_, index) => ({ index, embedding: vector(batchStart + index) }))
        .reverse();
      batchStart += texts.length;

      return Response.json({ data });
    });
    const texts = Array.from({ length: 130 }, (_, i) => `text ${i}`);

    const vectors = await embedTexts({ embeddingModel: model, texts });

    expect(vectors.map((v) => v[0])).toEqual(texts.map((_, i) => i));
    expect(fetchMock.mock.calls.map(([init]) => sentTexts(init))).toEqual([
      texts.slice(0, 128),
      texts.slice(128),
    ]);
  });

  test("an answer with a missing, repeated, unknown or wrongly sized vector is refused", async () => {
    const answers = [
      { data: [{ index: 0, embedding: vector(0) }] },
      {
        data: [
          { index: 0, embedding: vector(0) },
          { index: 0, embedding: vector(1) },
        ],
      },
      {
        data: [
          { index: 0, embedding: vector(0) },
          { index: 2, embedding: vector(1) },
        ],
      },
      {
        data: [
          { index: 0, embedding: vector(0) },
          { index: 1, embedding: [0.1, 0.2] },
        ],
      },
      { error: "not embeddings" },
    ];

    for (const answer of answers) {
      fetchMock.mockClear();
      fetchMock.mockResolvedValueOnce(Response.json(answer));
      const embedding = embedTexts({
        embeddingModel: model,
        texts: ["first", "second"],
      });
      await expect(embedding).rejects.toThrow();
      // Not a rate limit, server error or timeout: it fails at once.
      expect(fetchMock).toHaveBeenCalledTimes(1);
    }
  });

  test("rate limits, server errors, timeouts and network failures are retried", async () => {
    const failures = [
      () => openAiError(429, "rate_limit_exceeded"),
      () => openAiError(500, null),
      () => openAiError(503, null),
      () => {
        throw timeoutError();
      },
      () => {
        throw new TypeError("fetch failed");
      },
    ];

    for (const failure of failures) {
      fetchMock.mockReset();
      fetchMock
        .mockImplementationOnce(async () => failure())
        .mockImplementationOnce(async (init) => embeddingsFor(sentTexts(init)));

      const vectors = await embedTexts({
        embeddingModel: model,
        texts: ["runbook"],
      });

      expect(vectors).toEqual([vector(0)]);
      expect(fetchMock).toHaveBeenCalledTimes(2);
    }
  });

  test("ingest tries 6 times and search 3 before giving up", async () => {
    for (const [purpose, attempts] of [
      ["ingest", 6],
      ["search", 3],
    ] as const) {
      fetchMock.mockReset();
      fetchMock.mockImplementation(async () => openAiError(500, null));

      const embedding = embedTexts({
        embeddingModel: model,
        texts: ["runbook"],
        purpose,
      });

      await expect(embedding).rejects.toBeInstanceOf(EmbeddingError);
      expect(fetchMock).toHaveBeenCalledTimes(attempts);
    }
  });

  test("a refused request or an exhausted quota fails at once", async () => {
    for (const refusal of [
      () => openAiError(400, "invalid_request_error"),
      () => openAiError(401, "invalid_api_key"),
      () => openAiError(429, "insufficient_quota"),
    ]) {
      fetchMock.mockReset();
      fetchMock.mockImplementation(async () => refusal());

      const embedding = embedTexts({
        embeddingModel: model,
        texts: ["runbook"],
      });

      await expect(embedding).rejects.toBeInstanceOf(EmbeddingError);
      expect(fetchMock).toHaveBeenCalledTimes(1);
    }
  });

  test("a requested wait longer than the purpose allows fails at once", async () => {
    const tooLong = [
      { purpose: "ingest", headers: { "retry-after": "61" } },
      { purpose: "search", headers: { "retry-after": "6" } },
      { purpose: "search", headers: { "retry-after-ms": "5001" } },
    ] as const;

    for (const { purpose, headers } of tooLong) {
      fetchMock.mockReset();
      fetchMock.mockImplementation(async () =>
        openAiError(429, "rate_limit_exceeded", headers),
      );

      const embedding = embedTexts({
        embeddingModel: model,
        texts: ["runbook"],
        purpose,
      });

      await expect(embedding).rejects.toBeInstanceOf(EmbeddingError);
      expect(fetchMock).toHaveBeenCalledTimes(1);
    }
  });

  test("a requested wait within the limit is waited out", async () => {
    fetchMock
      .mockImplementationOnce(async () =>
        openAiError(429, "rate_limit_exceeded", { "retry-after-ms": "4000" }),
      )
      .mockImplementationOnce(async (init) => embeddingsFor(sentTexts(init)));

    await embedTexts({
      embeddingModel: model,
      texts: ["runbook"],
      purpose: "search",
    });

    expect(sleepMock).toHaveBeenCalledTimes(1);
    expect(sleepMock.mock.calls[0][0]).toBeGreaterThanOrEqual(4000);
  });

  test("errors and warnings name the status and code, never the key or the texts", async () => {
    const sourceText = "confidential incident timeline";
    fetchMock
      .mockImplementationOnce(async () => openAiError(500, "server_error"))
      .mockImplementationOnce(async () =>
        openAiError(400, "invalid_request_error"),
      );

    const error = await embedTexts({
      embeddingModel: model,
      texts: [sourceText],
    }).catch((caught: unknown) => caught);

    if (!(error instanceof EmbeddingError)) throw error;
    const logged = JSON.stringify(warnMock.mock.calls);
    expect(error.message).toContain("400");
    expect(error.message).toContain("invalid_request_error");
    expect(logged).toContain("500");
    for (const text of [error.message, logged]) {
      expect(text).not.toContain(apiKey);
      expect(text).not.toContain(sourceText);
      expect(text).not.toContain("details that must not be logged");
    }
  });
});
