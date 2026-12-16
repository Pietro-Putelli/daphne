# Ingest worker

`bun run ingest [--data-source X] [--watch]` scans the bucket, compares it
with Postgres and processes what changed.

## Decisions

- **A re-runnable job, no queue or workflow engine.**
  - _Rejected:_ Temporal, SQS: infrastructure without a v1 need. Because every
    step is idempotent, re-running the job is the retry.
  - _Revisit when:_ uploads must be indexed within seconds; S3 event
    notifications → SQS.
- **Change detection by ETag** against the `latest` row: unchanged objects
  are skipped without downloading.
- **Bounded concurrency,** so a large bucket doesn't flood the embedding API.
- **`--watch` polls the bucket** on an interval. _Rejected:_ S3 events, which
  don't exist locally.
- **A report per run:** added, updated, metadata-only, skipped, unsupported
  and failed documents. One failed file never stops the run.
