# Storage

Where documents and chunks live once [ingestion](ingestion.md) has produced
them, how they are indexed, and how the stores stay consistent.

| Store    | Holds                                          | Role                                                         |
| -------- | ---------------------------------------------- | ------------------------------------------------------------ |
| S3       | original files; each document's processed text | input, never modified; whole-document text written by ingest |
| Postgres | data sources and document revisions            | the source of truth; browsing and titles                     |
| Qdrant   | one point per chunk: vector, text, filter data | vector search                                                |

**Write order:** Qdrant and the processed text first, Postgres last.
Postgres only names a revision as current once its chunks and text exist.
After a crash in between, Postgres still points at the previous revision;
the next run sees the difference and redoes the work, except for a
[record put back to its earlier bytes](ingestion.md#the-ingest-worker).

## Postgres

**Code:** `src/server/db/migrations/`, `src/server/db/migrate.ts`, `cli/db-migrate.ts`,
`src/server/documents/data-sources.ts`, `revisions.ts`.

Two tables: `data_sources` (one per folder directly under `sources/`) and
`documents` (one row per revision of a file).

### Postgres is the source of truth

- **Chose:** Postgres decides which documents exist and which revision is
  current. Qdrant is derived and can be rebuilt from S3 and Postgres.
- **Why:** transactions and constraints. Search checks its hits against
  Postgres, so a leftover vector never reaches a user.
- **Rejected:** _Qdrant's payload as the record:_ no transactions across
  points and no unique constraints.
- **Cost:** each search makes one extra Postgres query.

### A random `uid` per data source

- **Chose:** `uid`, random and never reused, identifies the data source in
  Qdrant (the `data_source_uid` field).
- **Rejected:**
  - _The name:_ renaming a data source would rewrite every point. With
    `uid`, a rename touches one row.
  - _The numeric `id`:_ Postgres can hand out the same number again after a
    reset or restore, or on another machine, while Qdrant keeps its points.
    A new data source could then inherit an old one's chunks. A random id
    can't collide that way.

### One row per revision

- **Chose:** every revision of a document is a row with status `latest`,
  `superseded` or `deleted`. Recording a revision supersedes the old row and
  inserts the new one in one transaction. Deleting a document marks its
  latest row `deleted`; uploading the file again starts a new `latest` row. A partial unique index allows only one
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

## Qdrant

**Code:** `src/server/documents/vectors.ts` (the only access to Qdrant),
`cli/qdrant-init.ts` (`bun run qdrant:init`).

Each chunk is one point: its vector, its text, and the fields search filters
on. How chunks, points, the payload index and the HNSW graph relate:

```
 Document  runbooks/failover.md        (data source: engineering-handbook)
     │ split into chunks
     ▼
 ┌─────────┐ ┌─────────┐ ┌─────────┐
 │ chunk 1 │ │ chunk 2 │ │ chunk 3 │   pieces of text, ≤ 512 tokens by default
 └────┬────┘ └─────────┘ └─────────┘
      │ embed (OpenAI) → one vector per chunk
      ▼
 ┌─────────────────────────────────────────────────┐
 │ Point P1          (one point = one chunk)       │
 │   vector : [0.12, -0.03, …]   1536 numbers      │
 │   payload: text, document_id, data_source_uid,  │
 │            parents, tags                        │
 └─────────────────────────────────────────────────┘
   chunks 2 and 3 become P2 and P3 the same way

 Collection  chunks_text-embedding-3-large_1536
 holds every point, from every data source, and two kinds of index:

 PAYLOAD INDEX (reads the payload)    HNSW GRAPH (reads the vectors)
 "which points have this value?"      "which points are close to this one?"

 data_source_uid                      one graph per big data source:
   handbook  → P1 P2 P3 P7 …            handbook:   P1 ─── P2
   decisions → P4 P5                                 │  ╲   │
 parents                                             P7 ─── P3
   runbooks/ → P1 P2 P3                 decisions: too small, no graph

 SEARCH  "how do we fail over?" in handbook
   1. embed the question             → query vector Q
   2. payload index                  → allowed points: handbook's
   3. big data source: walk its graph toward Q
      small one:       compare Q with each allowed point
   4. take the top k points          → their payload text is the result
```

The payload index says which points are allowed; the graph finds the closest
of them fast. The sections below explain each part.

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
  - `payload_m=16`: for every **indexed keyword field that allows it**,
    Qdrant builds a separate graph for **each value with enough points**.
    For `data_source_uid`, that is one graph per data source.
  - A search filtered on one data source walks only that data source's
    graph, and no memory goes to a graph no query should use.
- **Which fields get graphs:** see [below](#which-fields-get-graphs).
- **Rejected:** _Qdrant's default global graph (`m=16`):_ neighbours cross
  data sources, so a filtered search walks other data sources' points and
  throws them away.
- **Consequence:** search makes one call per data source (see
  [search](search.md)).

### Which fields get graphs

"Index" means two different things in Qdrant, and a search uses both.

A search asks: **"the 10 chunks most similar to my question, but only inside
`runbooks/`"**. That is two separate problems:

1. **Which chunks are allowed?** Only those in `runbooks/`.
2. **Which allowed chunks are most similar to the question?**

**The payload index solves problem 1.** It is a plain lookup list, like the
index at the back of a book:

```
parents = "runbooks"    → chunks 12, 40, 97, 130 …
parents = "onboarding"  → chunks 3, 8, 55 …
```

It knows nothing about meaning; it only says which chunks carry a value. It
answers "is chunk 40 in `runbooks/`?" instantly, and "how many chunks are in
`runbooks/`?".

**The HNSW graph solves problem 2.** Every chunk is a vector: a point placed
by meaning, so chunks about failover sit near each other and chunks about
onboarding sit elsewhere. Finding the most similar chunks the slow way means
comparing the question with every vector. The graph avoids that: each vector
is linked to its closest neighbours, like a map of similar chunks. A search
starts somewhere, jumps to whichever neighbour is closer to the question, and
repeats until it can't get closer. It visits a few hundred vectors instead of
all of them.

**How they work together** in that search:

1. Qdrant walks the graph toward chunks similar to the question.
2. For each chunk it reaches, it asks the payload index "is this in
   `runbooks/`?" Yes: keep it. No: skip it and keep walking.
3. It stops when it has the 10 best allowed chunks.

**What `enable_hnsw: false` on `parents` means:** the lookup list for
`parents` stays, so step 2 still works; Qdrant just doesn't build an extra
graph for each folder. The search walks the data source's graph (step 1) and
uses the `parents` list to filter (step 2). In short: the payload index says
which chunks are allowed, the graph finds the most similar ones fast, and
`parents` needs only the first.

Two rules decide whether a value gets a graph:

1. **Is the field eligible?** With `payload_m=16`, every keyword-indexed
   field is, unless its index sets `enable_hnsw: false`.
2. **Is the value big enough?** Even on an eligible field, Qdrant only
   builds a graph for a value on more than about 1,600 points (see
   [when graphs are built](#when-graphs-are-built)). Smaller values never
   get one.

Both rules applied to a handbook of 30,000 chunks:

| Field                                | Eligible? | Points per value                                                    | Graph built?                        |
| ------------------------------------ | --------- | ------------------------------------------------------------------- | ----------------------------------- |
| `data_source_uid`                    | yes       | `<handbook>`: 30,000                                                | **yes**, the one every search walks |
| `document_id`                        | yes       | one document: about 5 to 50                                         | **no**: rule 2 stops it             |
| `parents`, if it were eligible       | yes       | `"engineering-handbook"`: 30,000 (every point); `"runbooks"`: 8,000 | yes, but unwanted                   |
| `parents`, with `enable_hnsw: false` | **no**    | same                                                                | **no**                              |
| `tags`                               | yes       | `"ops"`: however many chunks carry it                               | only for very common tags           |

- **Why only `parents`: it's about size.** The setting only matters for a
  field whose values are big enough to get graphs:
  - `document_id`: its values are always small (one document's chunks), so
    rule 2 already stops every graph. Nothing to disable.
  - `data_source_uid`: its values are big, and those graphs are the ones
    every search walks. We want them.
  - `parents`: its values are big too (the data source name is on every
    point, a folder can hold thousands), but those graphs would only copy
    the data source graph. So it is the one field we disable.
  - `tags`: a tag is rarely on enough chunks to get a graph, and when it is,
    the graph isn't a copy of another, so it stays on.
- **`parents` needs `enable_hnsw: false` because its values are big.** The
  data source's name is on every point, so its graph would be an exact copy
  of the `data_source_uid` graph, and big folders would get partial copies.
- **The setting removes only the graph.** `parents` keeps its payload index,
  which is what filters a search to one folder: Qdrant walks the data
  source's graph and keeps only that folder's points, or, for a small
  folder, compares its points one by one.

In practice the graphs are the data source graphs, plus a few for common
tags.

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

| Indexed value                   | Points | Graph?                                 |
| ------------------------------- | ------ | -------------------------------------- |
| `data_source_uid = <handbook>`  | 30,000 | yes: every handbook search walks it    |
| `data_source_uid = <decisions>` | 500    | no: compared directly, exact and fast  |
| `parents = "runbooks"`          | 8,000  | no: `parents` has `enable_hnsw: false` |
| `tags = "draft"`                | 40     | no                                     |
| one `document_id`               | a few  | no                                     |

For Daphne v1 (tens of thousands of chunks at most), graphs only start to
appear. The settings cost nothing now and are right as data grows.

### Payload and indexes

| Field               | Index                         | Used for                                  |
| ------------------- | ----------------------------- | ----------------------------------------- |
| `data_source_uid`   | keyword, **tenant**           | the filter on every call                  |
| `document_id`       | keyword                       | replacing one document's points           |
| `parents`           | keyword, `enable_hnsw: false` | searching within a folder                 |
| `tags`              | keyword                       | searching by tag                          |
| `source_updated_at` | integer                       | date filters                              |
| `chunk_index`       | none                          | order, neighbouring chunks (read back)    |
| `chunk_hash`        | none                          | the embedding cache (read back)           |
| `text`              | none                          | returned by search without another lookup |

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

`parents` is `[document_id, nearest folder, …, data source name]`, built
from the path by `documentParents` (`src/server/documents/revisions.ts`). Folder
ids are full paths ending in `/`: `runbooks/oncall/pager.md` in data source
`ops` gives `[runbooks/oncall/pager.md, runbooks/oncall/, runbooks/, ops]`.
Full paths keep two folders named `oncall` apart, and the trailing `/` keeps
a folder id from equalling a document id or a data source name. Searching
within a folder ("only under `runbooks/`") must filter **inside** the
Qdrant query: taking the top 10 of the whole data source and then dropping
other folders can leave one result, or none.

- **Rejected:**
  - _`data_source_uid`:_ covers the whole data source, not a folder.
  - _A prefix match on `document_id`:_ keyword matches are exact; Qdrant
    can't match `runbooks/` as a prefix.
  - _Listing the folder's documents in Postgres and filtering on
    `document_id ∈ […]`:_ works for 20 documents, not for 5,000.
- **No graphs of its own (`enable_hnsw: false`):** the data source's name is
  in every point's `parents`, so its graph would cover exactly the same
  points as the `data_source_uid` graph, and each folder's graph would
  repeat part of it. Without them, a folder search walks the data source's
  graph and keeps only that folder's points; a small folder is compared
  point by point. The index still makes the filter fast and lets Qdrant
  count matches.

### Writing a document

- **Chose:** delete all of the document's points (`document_id = X`), then
  insert the new ones, with random point ids.
- **Why:** deleting first clears whatever the last write left behind, so a
  retry never duplicates and ids need no meaning. Qdrant needs no
  `content_hash` and no stale-chunk filter.
- **Order inside one document:** write the [processed text](#processed-text),
  read the old points back for the
  [embedding cache](ingestion.md#embedding-cache), delete them, insert the
  new ones, then record the revision in Postgres.
- **Cost:** the document has no chunks between the delete and the end of the
  insert, or until the next run after a crash.
- **Rejected:** _insert the new points first, then delete the stale ones:_
  no gap, but it needs ids derived from the chunk and a filter that tells
  new chunks from old (`content_hash ≠ new`, or `chunk_index ≥ new count`).
  More code for a gap of seconds.
- **Writes wait** until Qdrant has applied them (`wait: true`).
- **Code:** `upsertDocument` and `deleteDocument` in
  `src/server/documents/writes.ts`.
- **Three outcomes:**
  1. Same text, metadata and ETag: nothing is written.
  2. Same text, other tags, folders, update time or ETag: the payload is
     updated in place, without re-embedding; the new row copies
     `chunk_count`.
  3. New text: the full write above; the new row's `chunk_count` is the
     number of points written.

  Both shortcuts first check that Qdrant holds exactly the chunks the text
  splits into: a write or delete that crashed after touching Qdrant can
  leave other chunks, or none, behind a row whose hashes still match, and
  the full write repairs it.

- **`chunk_count`** lets [`reconcile`](#repair) find documents whose points
  were lost after their row was written (a Qdrant restore, a manual
  delete). Ingest alone never notices: the file's ETag is unchanged.

### Deleting a document

- **Chose:** delete the document's points and its processed text (every
  revision's), then mark its latest row `deleted`. Both are deleted even
  when Postgres has no latest row, which also clears what a crashed write
  left behind.
- **Why in v1:** a file removed from the bucket must stop answering
  questions; answers already keep a copy of what they cited.
- **Rejected:** _deleting the row:_ citations point at revision ids, so the
  row stays.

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

## Processed text

**Code:** `src/server/documents/texts.ts`; the bucket layout is in
`src/server/storage.ts`.

- **Chose:** every write stores the document's extracted text in S3 as
  `processed/<data source uid>/<document id>/<content hash>.json`, holding
  `{ fullText, sections }`: the rendered section tree the splitter read and
  its text, exactly what the chunks were cut from. Originals live under
  `sources/`, so ingest never lists a processed copy as a source file.
- **Why:** reading a whole document must not mean downloading the original
  and parsing it again. That is slow for a PDF (Tika, minutes with OCR), its
  text could differ from what the chunks came from after an OCR or parser
  change, and the original's key holds only the newest file, so a cited
  older revision has nothing left to parse.
- **One copy per distinct text:** the key ends in the revision row's
  `content_hash`, so each revision names its copy without a column, and
  revisions that changed only metadata share one. Writing it again replaces
  it with the same text, so retries converge.
- **The data source's `uid`, not its name:** a data source recreated under an
  old name can't find the old one's copies.
- **Written on every upsert that passes the file checks,** including
  unchanged documents: `rechunk` gives documents ingested before this a copy.
- **Rejected:** _a `text` column in Postgres:_ up to 5 MB per revision, kept
  for every revision, in the table every browse query reads. _A separate
  bucket:_ prefixes already scope IAM and lifecycle rules; a bucket would
  only pay off for different encryption, replication or accounts.
- **Cost:** a write that fails after its copy leaves one no revision names.
  Nothing reads it, and nothing deletes it until the document is deleted.
  The key also adds about 113 bytes to the document id against S3's
  1,024-byte limit: a document id over about 900 bytes fails to ingest.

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

Postgres wins: anything in Qdrant without a `latest` row is an orphan.

- **Prevention first:** writes go Qdrant → Postgres, and
  every step is idempotent, so re-running ingest repairs most failures.
  **Code:** `src/server/ingest/repair.ts`, `cli/repair.ts`.

- **`bun run reconcile [--data-source X]`:** deletes chunks whose document
  has no latest revision (each re-checked right before deleting) and
  re-ingests documents whose chunk count in Qdrant differs from their
  revision's. A second run finds nothing, unless a re-ingest failed (not
  parsed, too large, gone from the bucket): that document is reported every
  run until it's resolved. _Rejected:_ cleaning up by hand.
- **`bun run rechunk [--data-source X]`:** an ingest that downloads every
  file regardless of its ETag. Upsert rewrites only documents whose stored
  chunks differ from what their text splits into now, and unchanged chunk
  texts keep their vectors. Use it after a chunk size, OCR or splitter
  change, or to give older documents their processed text. PDFs go through
  Tika again. It can't rebuild a document whose new split fails (headings
  taking half of a smaller chunk size) or a scan read with OCR that is now
  turned off (no text): those keep their previous chunks and are reported
  as not parsed.
- **`bun run stats`:** documents and chunks per data source, in Postgres and
  in Qdrant; a difference means "run reconcile".
- **Run them with no ingest running:** a document being written has chunks
  before its row, and reconcile would delete them as orphans (the next
  reconcile then rewrites the document, since its count is wrong); and two
  writers on one document can fail on the one-latest-revision index. Nothing
  enforces this in v1.
- **Changing the embedding model: not built yet.** The intended procedure
  is to build the new model's collection alongside, re-chunk into it, then
  switch the data source over; today `rechunk` writes only to the data
  source's current model, and nothing changes `embedding_model`.

## Browsing

**Code:** `src/server/db/migrations/0001_data_sources_and_documents.sql` (the browse indexes
below), `src/server/documents/browse.ts` (`listFolder`, `findDocuments`, and
`findTags`, described with its [tool](agentic-rag-tools.md#find_tags)),
`src/server/retrieval/browse-request.ts`, `src/app/api/browse/route.ts`.

```http
GET /api/browse?dataSource=ops&folder=runbooks/          # one folder
GET /api/browse?dataSource=ops&after=<last document id>  # next page
GET /api/browse?dataSource=ops&title=falover&tags=runbook,incident&under=runbooks/
Authorization: Bearer $DAPHNE_API_TOKEN
```

- **A folder listing** returns its subfolders (all of them) and one page of
  its documents, sorted by path (default 50, at most 1,000), with
  `nextAfter` for the next page. No `folder` means the data source's root.
- **Finding** works across up to 100 data sources: `title` matches a
  substring or a close spelling (trigram word similarity ≥ 0.5, set per
  query; the default 0.6 missed "falover" for "failover"), best match first;
  `tags` keeps documents with at least one tag of each kind given, as in
  [search](search.md#decisions), and is split at commas, so a tag that holds
  one can't be given here; `under` keeps documents at any depth below a
  folder.
- Documents come back without hashes or storage fields: data source,
  document id, revision id, title, type, tags, parents, update time, text
  size and chunk count.

Browsing finds documents without a question to embed: list a folder, find a
document by its title, filter by tag. The web app uses it, and so will the
agent: its "list this folder" and "find a document named…" tools run these
queries before it reads any text.

### Postgres, not Elasticsearch

- **Chose:** query the `latest` rows of `documents`, which already hold
  `title`, `parents`, `tags` and `source_updated_at`, with four partial
  indexes:

  ```sql
  CREATE EXTENSION pg_trgm;
  CREATE INDEX documents_latest_parents ON documents USING GIN (parents) WHERE status = 'latest';
  CREATE INDEX documents_latest_parent  ON documents (data_source_id, (parents[2]), document_id) WHERE status = 'latest';
  CREATE INDEX documents_latest_title   ON documents USING GIN (title gin_trgm_ops) WHERE status = 'latest';
  CREATE INDEX documents_latest_tags    ON documents USING GIN (tags) WHERE status = 'latest';
  ```

- **Why:** no third store to run, keep in step and rebuild. Browsing reads
  the source of truth, so it can't show a document Postgres has replaced.
- **Rejected:** _Elasticsearch:_ it would hold a copy of the same fields
  (folders, titles, tags, never chunk text) and need its own write step,
  repair and rebuild command.
- **Cost:** titles are not ranked with BM25 (see below).
- **Revisit when:** titles reach millions of rows, users search in several
  languages or with synonyms, or the UI needs live counts over large result
  sets.

### How the indexes work

A GIN index splits each value into pieces when the row is written and keeps,
for each piece, the list of rows that contain it:

```
row  parents                                            GIN: piece → rows
1    [runbooks/oncall/pager.md, runbooks/oncall/,       runbooks/        → 1, 2
      runbooks/, ops]                                    runbooks/oncall/ → 1
2    [runbooks/db.md, runbooks/, ops]                   decisions/       → 3
3    [decisions/pg.md, decisions/, ops]                 ops              → 1, 2, 3
```

`parents @> ARRAY['runbooks/']` reads one list (rows 1 and 2) instead of
every row. A plain B-tree can't do this: it indexes the whole array as one
value. `tags` works the same way.

- **Direct children:** `parents[2]` is the nearest folder, so
  `parents[2] = 'runbooks/'` lists a folder without its subfolders' files.
- **Titles:** `pg_trgm` splits text into three-letter pieces, so `sentinel`
  becomes `sen ent nti tin ine nel` (plus padded edges). `title ILIKE
'%sentinel%'` looks up rows that have all six, then checks the real match
  on those few. The same pieces tolerate typos: `sentinal` shares 6 of
  9 with `sentinel`, so `'sentinal' <% title` still finds it, ranked by
  `word_similarity`. Queries shorter than three letters give no pieces and
  read the data source's rows instead.
- **`WHERE status = 'latest'` on every query:** the indexes skip
  superseded revisions, and a query without that condition can't use them.

Measured on 200,000 rows: a folder listing went from 36 ms to 5 ms, a title
search from 80 ms to 0.1 ms.

### No BM25 ranking yet

BM25 ranks a match higher when its words are rare across all documents.
Postgres's built-in ranking doesn't look at other documents, and this setup
ranks titles by trigram similarity. For short titles that rarely changes the
first result, so it isn't needed for v1. When search evaluation exists, it
will tell whether keyword ranking helps, for titles or for chunk text. If it
does, the first option is BM25-style sparse vectors in Qdrant, next to the
dense ones, rather than a new store.
