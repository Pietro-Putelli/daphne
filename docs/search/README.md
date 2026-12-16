# Search

`bun run search "…"` and `POST /api/search` take a question and return the
most relevant chunks, each with its document and that document's latest
revision.

## Decisions

- **One query per data source,** results merged by score. Each data source
  has its own graph in Qdrant (see [storage](../storage.md)),
  so a query filtered on several at once has no shared graph to walk. Scores
  are comparable because every data source uses the same model and
  collection. _Rejected:_ one query across data sources, which needs a
  global graph.
- **Hits are checked against Postgres:** a hit whose document has no `latest`
  row is dropped and logged as an orphan. The content hash is not compared:
  while a document is being updated, its new chunks can be served moments
  before its revision row.
- **Filters:** folder (`parents`), tags, and time with exact bounds (`>` stays
  strictly greater).
- **Answers keep a copy of what they cite:** an answer stores each cited
  chunk's text with its document and revision id. The citation
  shows the text the answer used even after the document changes or is
  deleted. _Rejected:_ making search return only chunks of the exact latest
  revision; it needs content hashes in point ids and a stricter write order,
  and the copy already guarantees what the reader sees.
- **Browsing comes from Postgres:** folders, titles and tags (see
  [Storage](../storage.md#browsing)). Keyword search over chunk text and
  reranking are left out until an evaluation set shows they help.
