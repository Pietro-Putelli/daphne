import { apiError, noStore, refuseWithoutToken } from "@/server/api-access";
import { parseSearchRequest, runSearch } from "@/server/search-request";

export const dynamic = "force-dynamic";

/** A search request is a question and a few filters: 64 KB is plenty. */
const maxBodyBytes = 64 * 1024;

/**
 * Semantic search over chunks. Body: `{ query, dataSources, topK?, filter? }`
 * (see `parseSearchRequest`). Requires the API token.
 */
export async function POST(request: Request) {
  const refused = refuseWithoutToken(request);
  if (refused) return refused;

  // Refused before reading when the client says it's too big, and while
  // reading when it didn't say (a chunked body).
  const declared = Number(request.headers.get("content-length") ?? 0);
  if (declared > maxBodyBytes) return apiError(413, "The body is too large.");
  const text = await readBody(request);
  if (text === null) return apiError(413, "The body is too large.");
  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {
    return apiError(400, "The body must be JSON.");
  }
  const parsed = parseSearchRequest(body);
  if ("invalid" in parsed) {
    return apiError(400, parsed.invalid);
  }

  try {
    const outcome = await runSearch(parsed);
    switch (outcome.kind) {
      case "found":
        return Response.json({ hits: outcome.hits }, { headers: noStore });
      case "invalid":
        return apiError(400, outcome.reason);
      case "unknown-data-sources":
        return apiError(
          404,
          `Unknown data sources: ${outcome.names.join(", ")}`,
        );
    }
  } catch (error) {
    // The error stays in the server log: it can name internal hosts.
    console.error("Search failed:", error);
    return apiError(500, "Search failed.");
  }
}

/** The body as text, or null as soon as it passes `maxBodyBytes`. */
async function readBody(request: Request): Promise<string | null> {
  if (!request.body) return "";
  const reader = request.body.getReader();
  const parts: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > maxBodyBytes) {
      await reader.cancel();
      return null;
    }
    parts.push(value);
  }
  return new TextDecoder().decode(Buffer.concat(parts));
}
