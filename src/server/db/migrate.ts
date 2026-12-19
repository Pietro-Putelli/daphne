import { readdir } from "node:fs/promises";
import path from "node:path";
import { getDb } from "@/server/db";

// Applies the SQL files in src/server/db/migrations/ in name order
// (`bun run db:migrate`). Each file runs once, in its own transaction, and is
// recorded in schema_migrations by file name: never rename or edit a file once
// it has been applied anywhere; add a new one instead. There are no down
// migrations.

const migrationsDir = path.join(import.meta.dir, "migrations");

// Any fixed number works; it only has to be the same for every runner.
const migrationLockKey = 4_212_607;

export async function migrateDatabase(): Promise<string[]> {
  const sql = getDb();
  await sql`
    CREATE TABLE IF NOT EXISTS schema_migrations (
      name       text PRIMARY KEY,
      applied_at timestamptz NOT NULL DEFAULT now()
    )
  `;

  const files = (await readdir(migrationsDir))
    .filter((name) => name.endsWith(".sql"))
    .sort();

  const applied: string[] = [];
  for (const name of files) {
    const text = await Bun.file(path.join(migrationsDir, name)).text();
    const wasApplied = await sql.begin(async (tx) => {
      // Two runners started together wait here for each other, so a file is
      // never applied twice. The check below must come after the lock.
      await tx`SELECT pg_advisory_xact_lock(${migrationLockKey})`;
      const [done] =
        await tx`SELECT 1 FROM schema_migrations WHERE name = ${name}`;
      if (done) return false;
      await tx.unsafe(text);
      await tx`INSERT INTO schema_migrations (name) VALUES (${name})`;
      return true;
    });
    if (wasApplied) applied.push(name);
  }
  return applied;
}

if (import.meta.main) {
  const applied = await migrateDatabase();
  console.log(
    applied.length === 0
      ? "Database is up to date."
      : `Applied ${applied.join(", ")}.`,
  );
  await getDb().close();
}
