import { timingSafeEqual } from "node:crypto";
import { apiToken } from "./env";

/**
 * Checks the request's `Authorization: Bearer <token>` against
 * DAPHNE_API_TOKEN. Returns the response to send when the request may not
 * proceed, or null when it may.
 *
 * This stands in for real access control, which doesn't exist yet: anyone
 * with the token reads every data source. Route handlers that return source
 * text must call it before any other work.
 */
export function refuseWithoutToken(request: Request): Response | null {
  const headers = { "Cache-Control": "no-store" };
  let expected: string | null;
  try {
    expected = apiToken(process.env.DAPHNE_API_TOKEN);
  } catch (error) {
    // Says why the API refuses everything, without the token itself.
    console.error(error instanceof Error ? error.message : String(error));
    expected = null;
  }
  if (!expected) {
    return Response.json(
      { error: "The API is not configured." },
      { status: 503, headers },
    );
  }

  const header = request.headers.get("authorization") ?? "";
  const given = Buffer.from(
    header.startsWith("Bearer ") ? header.slice("Bearer ".length) : "",
  );
  const wanted = Buffer.from(expected);
  if (given.length !== wanted.length || !timingSafeEqual(given, wanted)) {
    return Response.json({ error: "Unauthorized." }, { status: 401, headers });
  }
  return null;
}
