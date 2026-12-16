import { refuseWithoutToken } from "@/server/api-access";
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
  const headers = { "Cache-Control": "no-store" };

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
          { headers },
        );
      case "found":
        return Response.json({ documents: outcome.documents }, { headers });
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
    console.error("Browse failed:", error);
    return Response.json({ error: "Browse failed." }, { status: 500, headers });
  }
}
