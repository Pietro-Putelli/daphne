# Vectors: Qdrant

Each chunk is embedded and stored in Qdrant with its text and the fields
search filters on.

## Qdrant as the vector store

- **Chose:** Qdrant, as its own service.
- **Rejected:**
  - _pgvector:_ one database fewer, but vector indexing and search would
    compete with transactional queries, and tenant-scoped filtered search is
    less mature.
  - _Elasticsearch kNN:_ Elasticsearch is there anyway for browsing, but its
    vector search is heavier on memory, and Qdrant's filtered search and
    tenant indexes are built for exactly this workload.
- **Cost:** another service to run and back up, and another store to keep in
  step with Postgres (see [consistency](06-consistency.md)).
- **Revisit when:** running it costs more than it saves at our scale.

## One embedding model: `text-embedding-3-large`

- **Chose:** the large model only: one collection, one tokenizer.
- **Rejected:** _`text-embedding-3-small`:_ about six times cheaper and
  faster, but weaker retrieval.
- **Revisit when:** embedding cost matters more than retrieval quality.

## Collections, ids and writes

- **One collection per model,** cosine distance.
- **A tenant wrapper:** every Qdrant call goes through one module that always
  filters on the data source's `uid` (the `data_source_uid` field), indexed as a tenant. No other
  code imports the Qdrant client.
- **Deterministic point ids** from (data source, document, chunk index): a
  retried write overwrites instead of duplicating. Random ids also work,
  but only when each upsert first deletes all of a document's
  points; writing first, as below, needs deterministic ids to stay safe to
  retry.
- **Insert new chunks, then delete stale ones:** a document never has zero
  chunks. _Rejected:_ delete then insert, which leaves the
  document without chunks until the insert finishes.
- **Writes wait** until Qdrant has applied them.
- **Embedding cache:** a chunk whose `chunkHash` already has a vector isn't
  embedded again, so editing one paragraph re-embeds only its chunks.
