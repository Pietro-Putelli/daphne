// Applies pending migrations (`bun run db:migrate`): see src/server/db/migrate.ts.
import { getDb } from "@/server/db";
// Not exported from @/server/db: the app imports that entry, and the migrator
// reads its folder through Bun's import.meta.dir, which Next can't bundle.
import { migrateDatabase } from "@/server/db/migrate";

const applied = await migrateDatabase();
console.log(
  applied.length === 0
    ? "Database is up to date."
    : `Applied ${applied.join(", ")}.`,
);
await getDb().close();
