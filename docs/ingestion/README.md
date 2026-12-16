# Ingestion

From a file in S3 to chunks in Qdrant and a revision in Postgres.

```
S3 object
  → is it new or changed?  (ETag against Postgres)      05-worker
  → parse into a section tree                           02-parsing
  → split into chunks of at most 512 tokens             03-chunking
  → embed, write chunks to Qdrant                       04-vectors
  → record the revision in Postgres                     01-metadata
when stores disagree: repair                            06-consistency
```

**Write order:** Qdrant first, Postgres last. Postgres only names a revision
as current once its chunks exist. After a crash in between, Postgres still
points at the previous revision; the next run sees the difference and redoes
the work.

## Reading order

1. [Metadata: Postgres](01-metadata.md)
2. [Parsing: section trees](02-parsing.md)
3. [Chunking](03-chunking.md)
4. [Vectors: Qdrant](04-vectors.md)
5. [Ingest worker](05-worker.md)
6. [Consistency and repair](06-consistency.md)

## Code

| Concept                          | Where                                             |
| -------------------------------- | ------------------------------------------------- |
| Data sources, document revisions | `src/server/core/data-sources.ts`, `documents.ts` |
| Section tree                     | `src/server/core/sections.ts`                     |
| Tokenizer, splitter              | `src/server/core/tokens.ts`, `splitter.ts`        |
| File → section tree              | `src/server/ingest/`                              |
| Schema                           | `src/server/migrations/`                          |

Debug commands: `bun run sections <path>` prints section trees;
`bun run chunks <path> [--max-chunk-size N]` prints chunks.
