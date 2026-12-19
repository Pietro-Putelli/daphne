import { expect, test } from "bun:test";
import { getDb } from "@/server/db";

test("PostgreSQL executes a query", async () => {
  const db = getDb();
  const [row] = await db`SELECT 2 + 3 AS sum`;
  expect(row.sum).toBe(5);
});
