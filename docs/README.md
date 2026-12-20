# Daphne: design

Daphne answers engineering questions from a team's documents, and each
answer keeps a copy of the passages it cites. These pages explain how documents get in
and become searchable, and why each part is built the way it is: what was
chosen, what was rejected and why, what the choice costs, and what would make
us revisit it.

## Pipeline

```
                 ┌──────────────── ingest worker ─────────────────┐
S3 bucket ──────►│ changed? → parse → split → embed → write       │
(original files) └───────────────────────────────┬────────────────┘
                                                 │
                                    ┌────────────┴────────────┐
                                    ▼                         ▼
                                 Qdrant                    Postgres
                            chunks + vectors      revisions: the source of truth;
                                                  browsing folders, titles, tags

search:  question → embed → Qdrant → keep hits that match Postgres → results
browse:  folder, title or tag → Postgres indexes → documents
```

## Reading order

1. [Ingestion](ingestion.md): from a file to chunks ready to store.
2. [Storage](storage.md): Postgres, Qdrant and their indexes; how they stay
   consistent.
3. [Search](search/README.md): from a question to cited passages.

## Principles behind every decision

- **Postgres is the source of truth.** Qdrant holds a copy that can be
  rebuilt from S3 and Postgres.
- **Every step is idempotent.** Re-running ingest after a crash converges
  instead of duplicating.
- **The fewest moving parts that serve v1.** One TypeScript library used by
  two processes, the ingest worker and the web app; no queue, no separate
  services.

## Out of scope for v1

| Left out                                    | Why                                                                        | What brings it in                                            |
| ------------------------------------------- | -------------------------------------------------------------------------- | ------------------------------------------------------------ |
| A queue between ingest and the core library | Ingest is a re-runnable job; a queue adds infrastructure without a v1 need | Ingest must react to uploads within seconds: S3 events → SQS |
| UI and permissions                          | v1 proves retrieval quality first                                          | First users outside the team                                 |
| Connectors (GitHub, Notion, Drive)          | Each only needs to write files to the bucket                               | A team asks for a source                                     |
| Word and PowerPoint                         | Same extraction service as PDF, more parsing to test                       | PDF extraction is stable                                     |
| Hybrid search and reranking                 | Needs an evaluation set to prove it helps                                  | Search evaluation shows keyword misses                       |

## End-to-end test

`tests/e2e/ingest-search.test.ts` runs the whole pipeline against the real
services: it seeds `dev/sample-docs/` under two scratch data sources
(`scratch-e2e-…`) in the source bucket, ingests, searches with folder and
tag filters, browses (including a title typo), edits and deletes a file,
kills an ingest midway and re-runs it, repairs deliberate orphans, and
re-chunks after a chunk-size change. It deletes its scratch objects, chunks
and rows at the end.

It is skipped unless `DAPHNE_E2E=1`, because it needs AWS and OpenAI
credentials (from `.env`) and the test services (Postgres, Qdrant, Tika
from `compose.test.yaml`, reached through `.env.test`):

```sh
make test-e2e
# or: bun run test:services && DAPHNE_E2E=1 bun test tests/e2e
```

It embeds the sample documents a few times: well under a cent per run.

Run it on its own, as above. The ingest integration test replaces
`@/server/storage` with an in-memory bucket for the whole `bun test` process,
so `DAPHNE_E2E=1 bun test` would run the e2e test against that fake bucket.
