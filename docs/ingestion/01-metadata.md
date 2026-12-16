# Metadata: Postgres

**Code:** `src/server/migrations/`, `src/server/migrate.ts`,
`src/server/core/data-sources.ts`, `documents.ts`.

Two tables: `data_sources` (one per top-level folder of the bucket) and
`documents` (one row per revision of a file).

## Postgres is the source of truth

- **Chose:** Postgres decides which documents exist and which revision is
  current. Qdrant and Elasticsearch are derived and can be rebuilt.
- **Why:** transactions and constraints. Search checks its hits against
  Postgres, so a leftover vector never reaches a user.
- **Rejected:** _Qdrant's payload as the record:_ no transactions across
  points and no unique constraints.
- **Cost:** each search makes one extra Postgres query.

## One row per revision

- **Chose:** every revision of a document is a row with status `latest` or
  `superseded`. Recording a revision supersedes the old row and inserts the
  new one in one transaction. A partial unique index allows only one `latest`
  row per document.
- **Why:** the document's history stays: an answer records which revision
  was current when it cited it (next to its copy of the text), and ingest
  compares a file with its latest row.
- **Rejected:**
  - _Updating the row in place:_ a citation's revision id would point at
    metadata that no longer matches its copied text.
  - _A separate history table:_ two tables to keep in step.
- **Cost:** the table grows with every edit; queries filter on `latest`,
  which the index covers.
- **Concurrency:** two writers recording the same document at once cannot
  both succeed; the unique index rejects the second.
- **Revisit when:** history takes real space; prune revisions no answer cites.

## Two hashes: content and metadata

- **Chose:** `content_hash` covers the text; `metadata_hash` covers title,
  tags, parents and update time.
- **Why:** a tag or folder change updates metadata without re-embedding.
- **Rejected:** _one hash over everything:_ a tag change would re-embed the
  whole document.
- **Note:** the title is part of every chunk's text, so a title change counts
  as a content change.

## A random internal id per data source

- **Chose:** `internal_id`, random and never reused, keys the data source in
  Qdrant and Elasticsearch.
- **Rejected:** _the name:_ renaming a data source would rewrite every
  vector.

## Hand-written SQL migrations

- **Chose:** numbered `.sql` files applied in order by `bun run db:migrate`.
  Each runs once, in its own transaction, under an advisory lock so two
  runners can't apply it twice. No down migrations: a mistake is fixed by a
  new file.
- **Why:** the schema relies on Postgres features (partial unique index,
  `CHECK` constraints) that read best as plain SQL. Queries are plain SQL
  next to the code that owns the concept; there is no repository layer.
- **Rejected:**
  - _An ORM (Prisma, Drizzle):_ hides the SQL the design depends on and adds
    a layer for a two-table schema.
  - _A migration framework:_ features v1 doesn't need.
- **Cost:** no schema diffing or automatic rollback.
- **Revisit when:** more people change the schema often.

## Left out

- **Deleting documents:** out of scope (see the [overview](../README.md)), so
  there is no `deleted` status.
- **`ocr_enabled`, `max_chunk_size`, `s3_last_modified`:** nothing reads
  them. The chunk size is a [code constant](03-chunking.md),
  and the ETag alone tells whether an object changed.
