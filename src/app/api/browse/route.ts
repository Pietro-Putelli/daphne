import { apiError, noStore, refuseWithoutToken } from "@/server/api-access";
import { runBrowse } from "@/server/browse-request";

export const dynamic = "force-dynamic";

/**
 * Lists a folder (`?dataSource=ops&folder=runbooks/`) or finds documents by
 * title, tags or folder (`?dataSource=ops&title=failover&tags=runbook`). See
 * `runBrowse`. Requires the API token.
 */
export async function GET(request: Request) {
  const refused = refuseWithoutToken(request);
  if (refused) return refused;

  try {
    const outcome = await runBrowse(new URL(request.url).searchParams);
    switch (outcome.kind) {
      case "folder":
        return Response.json(
          {
            folders: outcome.folders,
            documents: outcome.documents,
            nextAfter: outcome.nextAfter,
          },
          { headers: noStore },
        );
      case "found":
        return Response.json(
          { documents: outcome.documents },
          { headers: noStore },
        );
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
    console.error("Browse failed:", error);
    return apiError(500, "Browse failed.");
  }
}
