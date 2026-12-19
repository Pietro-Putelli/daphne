import { openAiApiKey } from "../env";

/**
 * The embedding models Daphne embeds with, and the vector size it asks each
 * for. Qdrant has one collection per entry (`vectors.ts`): changing a size
 * means a new collection and re-embedding every document.
 */
export const embeddingModels: readonly {
  embeddingModel: string;
  dimensions: number;
}[] = [{ embeddingModel: "text-embedding-3-large", dimensions: 1536 }];

/**
 * The embedding API refused or kept failing after every retry. Callers
 * should not retry it again at once: the retries already happened here.
 */
export class EmbeddingError extends Error {
  override name = "EmbeddingError";
}

/** The model new data sources embed with. */
export const defaultEmbeddingModel = embeddingModels[0].embeddingModel;

/** The vector size Daphne uses for `embeddingModel`. */
export function embeddingDimensions(embeddingModel: string): number {
  const model = embeddingModels.find(
    (candidate) => candidate.embeddingModel === embeddingModel,
  );

  if (!model) {
    throw new Error(`Unknown embedding model ${embeddingModel}.`);
  }

  return model.dimensions;
}

/**
 * Texts per request. 128 chunks of at most 2048 tokens (the largest chunk
 * size a data source may set, migration 0004) stay under the API's
 * per-request token limit.
 */
const batchSize = 128;

/**
 * How hard one request tries: attempts (the first included), the longest
 * wait between attempts that OpenAI may ask for, and each attempt's timeout.
 * Ingest can wait; a search has a reader waiting, so it gives up within
 * about a minute (3 × 15 s plus waits of at most 5 s).
 */
const retryPolicies = {
  ingest: { maxAttempts: 6, maxWaitMs: 60_000, requestTimeoutMs: 60_000 },
  search: { maxAttempts: 3, maxWaitMs: 5_000, requestTimeoutMs: 15_000 },
};

type RetryPolicy = (typeof retryPolicies)[keyof typeof retryPolicies];

/**
 * Embeds `texts` with `embeddingModel`, returning one vector per text in the
 * same order. Batches are sent one after another, so a large document waits
 * on rate limits instead of making them worse.
 *
 * Rate limits, server errors and timeouts are retried with a growing wait,
 * as patiently as `purpose` allows; any other error fails at once. Errors
 * name the HTTP status and OpenAI's error code only: never the key, and
 * never the texts, which are source text.
 */
export async function embedTexts({
  embeddingModel,
  texts,
  purpose = "ingest",
}: {
  embeddingModel: string;
  texts: string[];
  purpose?: keyof typeof retryPolicies;
}): Promise<number[][]> {
  const dimensions = embeddingDimensions(embeddingModel);
  const vectors: number[][] = [];

  for (let start = 0; start < texts.length; start += batchSize) {
    const batch = texts.slice(start, start + batchSize);
    vectors.push(
      ...(await embedBatchWithRetry(
        { embeddingModel, dimensions, texts: batch },
        retryPolicies[purpose],
      )),
    );
  }

  return vectors;
}

type Attempt =
  | { kind: "embedded"; vectors: number[][] }
  | { kind: "retry"; reason: string; waitAtLeastMs: number }
  | { kind: "failed"; reason: string };

async function embedBatchWithRetry(
  request: EmbeddingRequest,
  { maxAttempts, maxWaitMs, requestTimeoutMs }: RetryPolicy,
) {
  for (let attempt = 1; ; attempt++) {
    const outcome = await embedBatch(request, requestTimeoutMs);

    if (outcome.kind === "embedded") {
      return outcome.vectors;
    }

    if (outcome.kind === "failed" || attempt === maxAttempts) {
      throw new EmbeddingError(
        `Embedding failed after ${attempt} attempt(s): ${outcome.reason}.`,
      );
    }

    // A wait longer than the caller allows (for ingest a minute: a
    // long-window limit, e.g. per day) fails now; a later run retries.
    if (outcome.waitAtLeastMs > maxWaitMs) {
      throw new EmbeddingError(
        `Embedding refused: ${outcome.reason}; OpenAI asks to wait ${Math.ceil(outcome.waitAtLeastMs / 1000)} s.`,
      );
    }

    // 0.5 s, 1 s, 2 s, ..., or as long as OpenAI asks, plus jitter.
    const backoffMs = 500 * 2 ** (attempt - 1);
    const waitMs = Math.round(
      Math.max(backoffMs, outcome.waitAtLeastMs) + Math.random() * backoffMs,
    );

    console.warn(
      `Embedding attempt ${attempt} failed (${outcome.reason}); retrying in ${waitMs} ms.`,
    );
    await Bun.sleep(waitMs);
  }
}

type EmbeddingRequest = {
  embeddingModel: string;
  dimensions: number;
  texts: string[];
};

async function embedBatch(
  { embeddingModel, dimensions, texts }: EmbeddingRequest,
  requestTimeoutMs: number,
): Promise<Attempt> {
  // Read outside the `try` below, so a missing key fails at once instead of
  // being retried as a network error.
  const apiKey = openAiApiKey(process.env.OPENAI_API_KEY);

  let response: Response;
  try {
    response = await fetch("https://api.openai.com/v1/embeddings", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${apiKey}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        model: embeddingModel,
        input: texts,
        dimensions,
        encoding_format: "float",
      }),
      signal: AbortSignal.timeout(requestTimeoutMs),
    });
  } catch (error) {
    // A timeout or a network failure: the request may not have arrived.
    const name = error instanceof Error ? error.name : "unknown error";
    return { kind: "retry", reason: name, waitAtLeastMs: 0 };
  }

  if (!response.ok) {
    const code = await errorCode(response);
    const reason = `HTTP ${response.status}${code ? ` ${code}` : ""}`;

    // An exhausted quota also answers 429, but waiting doesn't refill it.
    const retryable =
      (response.status === 429 && code !== "insufficient_quota") ||
      response.status >= 500;
    return retryable
      ? { kind: "retry", reason, waitAtLeastMs: retryAfterMs(response) }
      : { kind: "failed", reason };
  }

  let body: unknown;
  try {
    body = await response.json();
  } catch (error) {
    // The timeout also covers reading the body, which can be cut short.
    const name = error instanceof Error ? error.name : "unknown error";
    return {
      kind: "retry",
      reason: `reading the response: ${name}`,
      waitAtLeastMs: 0,
    };
  }

  return {
    kind: "embedded",
    vectors: parseEmbeddings(body, texts.length, dimensions),
  };
}

/** OpenAI's error code, e.g. `rate_limit_exceeded`; never its message. */
async function errorCode(response: Response): Promise<string | null> {
  try {
    const body: unknown = await response.json();
    if (typeof body !== "object" || body === null || !("error" in body)) {
      return null;
    }

    const { error } = body;
    if (typeof error !== "object" || error === null) {
      return null;
    }

    const code = "code" in error ? error.code : null;
    const type = "type" in error ? error.type : null;
    if (typeof code === "string") {
      return code;
    }

    return typeof type === "string" ? type : null;
  } catch {
    return null;
  }
}

/** How long the response asks to wait, from `retry-after-ms` or `retry-after`. */
function retryAfterMs(response: Response): number {
  const milliseconds = Number(response.headers.get("retry-after-ms"));
  if (Number.isFinite(milliseconds) && milliseconds > 0) return milliseconds;

  const seconds = Number(response.headers.get("retry-after"));
  return Number.isFinite(seconds) && seconds > 0 ? seconds * 1000 : 0;
}

/**
 * Reads the response's vectors in input order. OpenAI tags each with the
 * index of its input; a missing, repeated or wrongly sized vector would store
 * a chunk under another chunk's meaning, so it fails the whole batch.
 */
function parseEmbeddings(
  body: unknown,
  count: number,
  dimensions: number,
): number[][] {
  const data =
    typeof body === "object" && body !== null && "data" in body
      ? body.data
      : null;
  if (!Array.isArray(data) || data.length !== count) {
    throw new Error(`Expected ${count} embeddings in the response.`);
  }

  const vectors: (number[] | undefined)[] = new Array(count);
  for (const item of data) {
    const index: unknown = item?.index;
    const embedding: unknown = item?.embedding;
    if (
      typeof index !== "number" ||
      !Number.isInteger(index) ||
      index < 0 ||
      index >= count ||
      vectors[index] !== undefined ||
      !Array.isArray(embedding) ||
      embedding.length !== dimensions ||
      !embedding.every((value) => typeof value === "number")
    ) {
      throw new Error("Unexpected embedding in the response.");
    }

    vectors[index] = embedding;
  }

  return vectors.map((vector) => {
    if (!vector) throw new Error("Missing embedding in the response.");
    return vector;
  });
}
