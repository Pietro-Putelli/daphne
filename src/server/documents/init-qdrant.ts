// Creates the Qdrant collections and payload indexes (`bun run qdrant:init`).
// Safe to run again: existing collections and indexes are left as they are.
import { createChunkCollections } from "./vectors";

if (import.meta.main) {
  for (const { collection, isNew } of await createChunkCollections()) {
    console.log(`${collection}: ${isNew ? "created" : "already exists"}.`);
  }
}
