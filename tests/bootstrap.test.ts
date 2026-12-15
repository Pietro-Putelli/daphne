import { expect, test } from "bun:test";
import { getDb } from "../src/server/db";
import { databaseUrl } from "../src/server/env";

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

test("PostgreSQL executes a query", async () => {
  const db = getDb();
  const [row] = await db`SELECT 2 + 3 AS sum`;
  expect(row.sum).toBe(5);
});
