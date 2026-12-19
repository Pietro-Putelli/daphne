import { setEnv } from "./env";
import { fakeFetch } from "./fake-fetch";

/** A text containing this makes the fake answer HTTP 400, which isn't retried. */
export const embeddingFailsMarker = "EMBEDDING_FAILS";

/**
 * Replaces the OpenAI embeddings API for integration tests. Each text gets a
 * deterministic vector: every word is hashed into one dimension and the
 * vector normalized, so the same text always gets the same vector and texts
 * sharing words are close. Requests to `realOrigins` (the test services) go
 * to the real `fetch`; see `fakeFetch`.
 *
 * `takeReceived` returns the texts sent for embedding since its last call.
 * `restore` puts the real `fetch` and `OPENAI_API_KEY` back.
 */
export function fakeOpenAi({ realOrigins }: { realOrigins: string[] }): {
  takeReceived(): string[];
  restore(): void;
} {
  const originalKey = process.env.OPENAI_API_KEY;
  setEnv("OPENAI_API_KEY", "sk-fake-for-tests");

  let received: string[] = [];
  const { answer, restore } = fakeFetch({ realOrigins });
  answer.mockImplementation(async (init) => {
    const { input, dimensions } = JSON.parse(String(init?.body));
    received.push(...input);

    if (input.some((text: string) => text.includes(embeddingFailsMarker))) {
      return Response.json(
        { error: { code: "invalid_request_error" } },
        { status: 400 },
      );
    }

    const data = input.map((text: string, index: number) => ({
      index,
      embedding: wordVector(text, dimensions),
    }));
    return Response.json({ data });
  });

  return {
    takeReceived() {
      const texts = received;
      received = [];

      return texts;
    },
    restore() {
      restore();
      setEnv("OPENAI_API_KEY", originalKey);
    },
  };
}

function wordVector(text: string, dimensions: number): number[] {
  const vector = new Array<number>(dimensions).fill(0);
  for (const word of text.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []) {
    vector[Number(Bun.hash(word) % BigInt(dimensions))] += 1;
  }

  // A text without words still needs a vector Qdrant can compare.
  if (!vector.some((value) => value !== 0)) vector[0] = 1;

  const length = Math.hypot(...vector);
  return vector.map((value) => value / length);
}
