# Storage

Where documents and chunks live once [ingestion](ingestion.md) has produced
them, how they are indexed, and how the stores stay consistent.

| Store         | Holds                                          | Role                      |
| ------------- | ---------------------------------------------- | ------------------------- |
| S3            | the original files                             | input, never modified     |
| Postgres      | data sources and document revisions            | the source of truth       |
| Qdrant        | one point per chunk: vector, text, filter data | vector search             |
| Elasticsearch | documents and folders (planned, see below)     | browsing and title search |

**Write order:** Qdrant first, Postgres last. Postgres only names a revision
as current once its chunks exist. After a crash in between, Postgres still
points at the previous revision; the next run sees the difference and redoes
the work.

## Postgres

**Code:** `src/server/migrations/`, `src/server/migrate.ts`,
`src/server/core/data-sources.ts`, `documents.ts`.

Two tables: `data_sources` (one per top-level folder of the bucket) and
`documents` (one row per revision of a file).

### Postgres is the source of truth

- **Chose:** Postgres decides which documents exist and which revision is
  current. Qdrant and Elasticsearch are derived and can be rebuilt from S3
  and Postgres.
- **Why:** transactions and constraints. Search checks its hits against
  Postgres, so a leftover vector never reaches a user.
- **Rejected:** _Qdrant's payload as the record:_ no transactions across
  points and no unique constraints.
- **Cost:** each search makes one extra Postgres query.

### A random `uid` per data source

- **Chose:** `uid`, random and never reused, identifies the data source in
  Qdrant (the `data_source_uid` field) and Elasticsearch.
- **Rejected:**
  - _The name:_ renaming a data source would rewrite every point and every
    Elasticsearch entry. With `uid`, a rename touches one row.
  - _The numeric `id`:_ Postgres can hand out the same number again after a
    reset or restore, or on another machine, while Qdrant keeps its points.
    A new data source could then inherit an old one's chunks. A random id
    can't collide that way.

### One row per revision

- **Chose:** every revision of a document is a row with status `latest` or
  `superseded`. Recording a revision supersedes the old row and inserts the
  new one in one transaction. A partial unique index allows only one
  `latest` row per document.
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
- **Revisit when:** history takes real space; prune revisions no answer
  cites.

### Two hashes: content and metadata

- **Chose:** `content_hash` covers the text; `metadata_hash` covers title,
  tags, parents and update time.
- **Why:** a tag or folder change updates metadata without re-embedding.
- **Rejected:** _one hash over everything:_ a tag change would re-embed the
  whole document.
- **Note:** the title is part of every chunk's text, so a title change
  counts as a content change.
- `content_hash` lives in Postgres only; Qdrant doesn't need it (see
  [writing a document](#writing-a-document)).

### Hand-written SQL migrations

- **Chose:** numbered `.sql` files applied in order by `bun run db:migrate`.
  Each runs once, in its own transaction, under an advisory lock so two
  runners can't apply it twice. No down migrations: a mistake is fixed by a
  new file.
  - _Exception:_ until any real data exists, `0001` is edited in place and
    local databases are rebuilt.
- **Why:** the schema relies on Postgres features (partial unique index,
  `CHECK` constraints) that read best as plain SQL. Queries are plain SQL
  next to the code that owns the concept; there is no repository layer.
- **Rejected:**
  - _An ORM (Prisma, Drizzle):_ hides the SQL the design depends on and
    adds a layer for a two-table schema.
  - _A migration framework:_ features v1 doesn't need.
- **Cost:** no schema diffing or automatic rollback.
- **Revisit when:** more people change the schema often.

### Left out

- **Deleting documents:** out of scope (see the [overview](README.md)), so
  there is no `deleted` status.
- **`ocr_enabled`, `max_chunk_size`, `s3_last_modified`:** nothing reads
  them. The chunk size is a [code constant](ingestion.md#512-tokens-a-constant-in-code),
  and the ETag alone tells whether an object changed.

## Qdrant

**Code:** `src/server/core/vectors.ts` (the only access to Qdrant),
`src/server/init-qdrant.ts` (`bun run qdrant:init`).

Each chunk is one point: its vector, its text, and the fields search filters
on.

### Qdrant as the vector store

- **Chose:** Qdrant, as its own service.
- **Rejected:**
  - _pgvector:_ one database fewer, but vector indexing and search would
    compete with transactional queries, and tenant-scoped filtered search is
    less mature.
  - _Elasticsearch kNN:_ its vector search is heavier on memory, and
    Qdrant's filtered search and tenant indexes are built for this workload.
- **Cost:** another service to run and back up, and another store to keep
  in step with Postgres.
- **Revisit when:** running it costs more than it saves at our scale.

### One collection, one graph per data source

- **Collection:** `chunks_text-embedding-3-large_1536`, cosine distance,
  1536 dimensions. One collection per model and size; every data source
  shares it.
- **`m=0`, `payload_m=16`:**
  - `m=0`: Qdrant builds **no graph over the whole collection**.
  - `payload_m=16`: for every **indexed keyword field**, Qdrant builds a
    separate graph for **each value with enough points**. For
    `data_source_uid`, that is one graph per data source.
  - A search filtered on one data source walks only that data source's
    graph, and no memory goes to a graph no query should use.
- **Rejected:** _Qdrant's default global graph (`m=16`):_ neighbours cross
  data sources, so a filtered search walks other data sources' points and
  throws them away.
- **Consequence:** search makes one call per data source (see
  [search](search/README.md)).

### When graphs are built

An HNSW graph links each vector to its nearest neighbours, so a search hops
toward the answer instead of comparing the question with every vector. It
is never built when the collection is created:

1. **Creating the collection** only saves the settings and the payload
   indexes. The indexes must exist **before** any data: Qdrant only builds
   per-value graphs for fields that are already indexed.
2. **Points are written** into segments. A segment under Qdrant's indexing
   threshold (about 20 MB of vectors, roughly 3,300 vectors of 1536
   dimensions) has no graph: a search compares every matching point, which
   is exact.
3. **A segment grows past the threshold,** and Qdrant's background
   optimizer builds its index: one graph per indexed keyword value with more
   than about 1,600 points in that segment (Qdrant's full-scan threshold,
   about 10 MB of vectors).
4. **At search time,** Qdrant estimates how many points match the filter.
   Many: it walks the value's graph. Few: it compares them all directly.
   Points written while the optimizer runs are compared directly, so results
   are always complete.

**Example** (invented sizes): the handbook has 30,000 chunks, the
architecture decisions 500.

| Indexed value                   | Points | Graph?                                |
| ------------------------------- | ------ | ------------------------------------- |
| `data_source_uid = <handbook>`  | 30,000 | yes: every handbook search walks it   |
| `data_source_uid = <decisions>` | 500    | no: compared directly, exact and fast |
| `parents = "runbooks"`          | 8,000  | yes                                   |
| `tags = "draft"`                | 40     | no                                    |
| one `document_id`               | a few  | no                                    |

For Daphne v1 (tens of thousands of chunks at most), graphs only start to
appear. The settings cost nothing now and are right as data grows.

### Payload and indexes

| Field               | Index               | Used for                                  |
| ------------------- | ------------------- | ----------------------------------------- |
| `data_source_uid`   | keyword, **tenant** | the filter on every call                  |
| `document_id`       | keyword             | replacing one document's points           |
| `parents`           | keyword             | searching within a folder                 |
| `tags`              | keyword             | searching by tag                          |
| `source_updated_at` | integer             | date filters                              |
| `chunk_index`       | none                | order, neighbouring chunks (read back)    |
| `chunk_hash`        | none                | the embedding cache (read back)           |
| `text`              | none                | returned by search without another lookup |

- **A keyword index** works like the index at the back of a book: for each
  value, the list of points that have it. Qdrant jumps straight to the
  matching points and knows how many there are, so it can pick between a
  graph and a direct comparison.
- **A tenant index** is a keyword index plus one hint: every query filters
  on this field. Qdrant then stores each value's points together on disk, so
  one data source's search reads one block. Only `data_source_uid` has it.
- **Only fields we filter on are indexed.** Filtering on a field without an
  index means reading every candidate's payload, and Qdrant can't estimate
  how many match. Fields only read back need no index.
- **All indexes are created with the collection** (`bun run qdrant:init`),
  before any data.

### Why `parents` is in Qdrant

`parents` is `[document_id, nearest folder, …, data source name]`. Searching
within a folder ("only under `runbooks/`") must filter **inside** the
Qdrant query: taking the top 10 of the whole data source and then dropping
other folders can leave one result, or none.

- **Rejected:**
  - _`data_source_uid`:_ covers the whole data source, not a folder.
  - _A prefix match on `document_id`:_ keyword matches are exact; Qdrant
    can't match `runbooks/` as a prefix.
  - _Listing the folder's documents in Postgres and filtering on
    `document_id ∈ […]`:_ works for 20 documents, not for 5,000.
- **Cost:** common `parents` and `tags` values get their own graphs. The
  data source's name is in every point's `parents`, so its graph covers
  exactly the same points as the `data_source_uid` graph: a duplicate. At
  30,000 chunks it is about 4 MB next to 180 MB of vectors. See the open
  decisions.

### Writing a document

- **Chose:** delete all of the document's points (`document_id = X`), then
  insert the new ones, with random point ids.
- **Why:** deleting first clears whatever the last write left behind, so a
  retry never duplicates and ids need no meaning. Qdrant needs no
  `content_hash` and no stale-chunk filter.
- **Order inside one document:** read the old points back for the
  [embedding cache](ingestion.md#embedding-cache), delete them, insert the
  new ones, then record the revision in Postgres.
- **Cost:** the document has no chunks between the delete and the end of the
  insert, or until the next run after a crash.
- **Rejected:** _insert the new points first, then delete the stale ones:_
  no gap, but it needs ids derived from the chunk and a filter that tells
  new chunks from old (`content_hash ≠ new`, or `chunk_index ≥ new count`).
  More code for a gap of seconds.
- **Writes wait** until Qdrant has applied them (`wait: true`).

### Safe access

Every Qdrant call goes through one module, the only code that imports the
Qdrant client. Each function takes a data source and adds the
`data_source_uid` filter itself; writes set `data_source_uid` on every point
themselves. A call without a data source doesn't compile.

### Not on one node

Shard keys, quantization and vectors on disk are left out. Quantization and
on-disk vectors can be enabled later on the same collection. Custom sharding
is fixed when the collection is created: enabling it later means a new
collection and re-embedding, a few dollars at our size.

## Citations and consistency

### Answers keep a copy of what they cite

- **Chose:** an answer stores each cited chunk's text, with its
  `document_id` and the revision that was `latest` when it was found.
- **Why:** the citation shows the text the answer used even after the
  document changes or is deleted.
- **Consequence:** search drops a hit only when its document has no
  `latest` row. It doesn't compare content hashes: while a document is being
  updated, its new chunks can be served moments before its revision row.
- **Rejected:** _search returning only chunks of the exact latest revision:_
  it needs content hashes in point ids and a stricter write order, and the
  copy already guarantees what the reader sees.

### Repair

Postgres wins: anything in Qdrant or Elasticsearch without a `latest` row is
an orphan.

- **Prevention first:** writes go Qdrant → Postgres → Elasticsearch, and
  every step is idempotent, so re-running ingest repairs most failures.
- **`bun run reconcile`:** deletes orphaned points and re-ingests documents
  whose chunk count differs from Qdrant's. _Rejected:_ cleaning up by hand.
- **`bun run rechunk`:** re-parses from S3 and re-ingests, after a change to
  the splitter, the chunk size or the model.
- **Changing the embedding model:** build the new model's collection
  alongside, re-chunk into it, then switch the data source over.

## Browsing

The plan uses Elasticsearch for listing folders and searching titles. At v1
size Postgres can do both from the `documents` table it already has:

| Need                             | In Postgres                                 |
| -------------------------------- | ------------------------------------------- |
| List a folder                    | `parents` with a GIN index (`parents @> …`) |
| Search titles, tolerant of typos | `pg_trgm` with a trigram index on `title`   |
| Filter by tags or date           | `tags @> …`, `source_updated_at`            |

Postgres would mean no third store to keep in step and no rebuild command.
Elasticsearch pays off with relevance-ranked, multilingual title search over
millions of documents, or keyword search over chunk text alongside vectors.
Undecided; see below.

## Open decisions

1. **The data source name in `parents`:** drop it to avoid the duplicate
   graph? `data_source_uid` already identifies the data source.
2. **Browsing:** Postgres for v1 (recommended), or Elasticsearch?
3. **The data-source separation check:** a `bun test` with Qdrant in CI, or
   a one-off script?
