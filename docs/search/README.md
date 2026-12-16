# Search

`bun run search "…"` and `POST /api/search` take a question and return the
most relevant chunks, each with its document and that document's latest
revision.

## Decisions

- **One query across all selected data sources,** filtered by tenant.
  _Rejected:_ one query per data source: more round trips, and scores merged
  by hand.
- **Hits are checked against Postgres:** a hit whose document has no `latest`
  row is dropped and logged as an orphan. The content hash is not compared:
  while a document is being updated, its new chunks can be served moments
  before its revision row.
- **Filters:** folder (`parents`), tags, and time with exact bounds (`>` stays
  strictly greater).
- **Answers keep a copy of what they cite:** an answer stores
  each cited chunk's text; Daphne adds the document and revision id. The citation
  shows the text the answer used even after the document changes or is
  deleted. _Rejected:_ making search return only chunks of the exact latest
  revision; it needs content hashes in point ids and a stricter write order,
  and the copy already guarantees what the reader sees.
- **Elasticsearch for browsing:** folders and titles only. Keyword search
  over chunk text and reranking are left out until an evaluation set shows
  they help.
