# Consistency and repair

Three stores hold copies of the same documents, so they can disagree after a
crash or a bug. Postgres wins: anything in Qdrant or Elasticsearch without a
`latest` row in Postgres is an orphan.

## Decisions

- **Prevention first:** writes go Qdrant → Postgres → Elasticsearch, and
  every step is idempotent, so re-running ingest repairs most failures.
- **Search filters out orphans:** hits are checked against Postgres before
  they're returned.
- **`bun run reconcile`:** deletes orphaned points and re-ingests documents
  whose chunk count differs from Qdrant's. _Rejected:_ cleaning up by hand.
- **`bun run rechunk`:** re-parses from S3 and re-ingests, after a change to
  the splitter, the chunk size or the model.
- **`bun run reindex-es`:** rebuilds Elasticsearch into a new index from
  Postgres, then swaps the alias.
- **Changing the embedding model:** build the new model's collection
  alongside, re-chunk into it, then switch the data source over.
