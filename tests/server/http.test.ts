import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { refuseWithoutToken } from "@/server/http";
import { setEnv } from "../support/env";

const token = "t".repeat(40);
const originalToken = process.env.DAPHNE_API_TOKEN;

function requestWith(authorization?: string): Request {
  const headers = authorization ? { authorization } : undefined;
  return new Request("http://localhost/api/search", { headers });
}

async function expectRefusal(response: Response | null, status: number) {
  if (!response) throw new Error("expected a refusal");

  expect(response.status).toBe(status);
  expect(response.headers.get("cache-control")).toBe("no-store");
  expect(await response.text()).not.toContain(token);
}

describe("refuseWithoutToken", () => {
  beforeEach(() => {
    process.env.DAPHNE_API_TOKEN = token;
  });

  afterEach(() => {
    setEnv("DAPHNE_API_TOKEN", originalToken);
  });

  test("the right bearer token lets the request through", () => {
    expect(refuseWithoutToken(requestWith(`Bearer ${token}`))).toBeNull();
  });

  test("a missing, malformed or wrong token is unauthorized", async () => {
    const headers = [
      undefined,
      token,
      `Basic ${token}`,
      `Bearer ${token.slice(1)}x`,
      `Bearer ${token}x`,
      `Bearer ${token.slice(1)}`,
      "Bearer ",
    ];

    for (const header of headers) {
      await expectRefusal(refuseWithoutToken(requestWith(header)), 401);
    }
  });

  test("without a usable configured token every request is refused", async () => {
    const logged = spyOn(console, "error").mockImplementation(() => {});
    const shortToken = "s".repeat(31);

    for (const configured of [undefined, "", shortToken]) {
      setEnv("DAPHNE_API_TOKEN", configured);
      const request = requestWith(`Bearer ${configured ?? ""}`);
      await expectRefusal(refuseWithoutToken(request), 503);
    }

    // Why the API refuses, without the configured value.
    expect(logged).toHaveBeenCalled();
    expect(JSON.stringify(logged.mock.calls)).not.toContain(shortToken);
    logged.mockRestore();
  });
});
