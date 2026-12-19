import { mock, spyOn, type Mock } from "bun:test";

/** How the fake answers one request, given what the code sent. */
export type FetchAnswer = (init: RequestInit | undefined) => Promise<Response>;

/**
 * Replaces `fetch` for a provider the code calls (OpenAI, Tika). Tests set
 * the answers and read the requests on `answer`; `restore` puts the real
 * `fetch` back. Every request reaches `answer`, whatever its URL.
 */
export function fakeFetch(): { answer: Mock<FetchAnswer>; restore(): void } {
  const answer = mock<FetchAnswer>(async () => {
    throw new Error("No answer set for this request.");
  });
  const fetchSpy = spyOn(globalThis, "fetch").mockImplementation(
    Object.assign(
      (_input: RequestInfo | URL, init?: RequestInit) => answer(init),
      {
        preconnect: fetch.preconnect,
      },
    ),
  );

  return { answer, restore: () => fetchSpy.mockRestore() };
}
