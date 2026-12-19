import { mock, spyOn, type Mock } from "bun:test";

/** How the fake answers one request, given what the code sent. */
export type FetchAnswer = (init: RequestInit | undefined) => Promise<Response>;

/**
 * Replaces `fetch` for a provider the code calls (OpenAI, Tika). Tests set
 * the answers and read the requests on `answer`; `restore` puts the real
 * `fetch` back.
 *
 * Every request reaches `answer`, whatever its URL, except those to
 * `realOrigins`, which go to the real `fetch`. Integration tests pass the
 * test services there (Qdrant and Tika), whose clients use `fetch` too. A
 * request without an answer fails, so nothing reaches a real provider.
 */
export function fakeFetch({
  realOrigins = [],
}: { realOrigins?: string[] } = {}): {
  answer: Mock<FetchAnswer>;
  restore(): void;
} {
  const answer = mock<FetchAnswer>(async () => {
    throw new Error("No answer set for this request.");
  });
  const passedThrough = new Set(realOrigins.map((url) => new URL(url).origin));
  const realFetch = globalThis.fetch;

  const fakedFetch = (input: RequestInfo | URL, init?: RequestInit) => {
    const url = input instanceof Request ? input.url : String(input);
    if (passedThrough.has(new URL(url).origin)) return realFetch(input, init);

    return answer(init);
  };
  const fetchSpy = spyOn(globalThis, "fetch").mockImplementation(
    Object.assign(fakedFetch, { preconnect: fetch.preconnect }),
  );

  return { answer, restore: () => fetchSpy.mockRestore() };
}
