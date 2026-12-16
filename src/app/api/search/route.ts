import { refuseWithoutToken } from "@/server/api-access";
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
  const headers = { "Cache-Control": "no-store" };

  // Refused before reading when the client says it's too big, and after
  // reading when it didn't say (a chunked body).
  const declared = Number(request.headers.get("content-length") ?? 0);
  if (declared > maxBodyBytes) {
    return Response.json(
      { error: "The body is too large." },
      { status: 413, headers },
    );
  }
  const text = await request.text();
  if (Buffer.byteLength(text) > maxBodyBytes) {
    return Response.json(
      { error: "The body is too large." },
      { status: 413, headers },
    );
  }
  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {
    return Response.json(
      { error: "The body must be JSON." },
      { status: 400, headers },
    );
  }
  const parsed = parseSearchRequest(body);
  if ("invalid" in parsed) {
    return Response.json({ error: parsed.invalid }, { status: 400, headers });
  }

  try {
    const outcome = await runSearch(parsed);
    switch (outcome.kind) {
      case "found":
        return Response.json({ hits: outcome.hits }, { headers });
      case "invalid":
        return Response.json(
          { error: outcome.reason },
          { status: 400, headers },
        );
      case "unknown-data-sources":
        return Response.json(
          { error: `Unknown data sources: ${outcome.names.join(", ")}` },
          { status: 404, headers },
        );
    }
  } catch (error) {
    // The error stays in the server log: it can name internal hosts.
    console.error("Search failed:", error);
    return Response.json({ error: "Search failed." }, { status: 500, headers });
  }
}
