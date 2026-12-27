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
answer:  question → make room if the conversation is long → agent loop (search, read, browse; up to 32 steps)
                  → answer naming its documents
```

## Reading order

1. [Ingestion](ingestion.md): from a file to chunks ready to store.
2. [Storage](storage.md): Postgres, Qdrant and their indexes; how they stay
   consistent.
3. [Search](search.md): from a question to cited passages.
4. [Agentic RAG](agentic-rag.md): the agent loop, citations, and how a
   conversation is replayed to the model, however long it gets.
5. [Agentic RAG tools](agentic-rag-tools.md): what the model can call, and how
   it finds the right tag to filter by.
6. [Context management](context-management.md): how a long conversation stays
   within the model's budget, with a real example.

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
| Connectors (GitHub, Notion, Drive)          | Each only needs to write [records](ingestion.md#app-data-records) to S3    | A team asks for a source                                     |
| Word and PowerPoint                         | Same extraction service as PDF, more parsing to test                       | PDF extraction is stable                                     |
| Hybrid search and reranking                 | Needs an evaluation set to prove it helps                                  | Search evaluation shows keyword misses                       |
