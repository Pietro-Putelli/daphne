import { expect, test } from "bun:test";
import { databaseUrl } from "@/server/env";

test("requires a PostgreSQL connection URL", () => {
  for (const value of [
    undefined,
    "",
    "mysql://localhost/daphne",
    "postgres://",
  ]) {
    expect(() => databaseUrl(value)).toThrow("DATABASE_URL");
  }
});
