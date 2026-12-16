# Search

`bun run search "…"` and `POST /api/search` take a question and return the
most relevant chunks, each with the document revision it came from.

## Decisions

- **One query across all selected data sources,** filtered by tenant.
  _Rejected:_ one query per data source: more round trips, and scores merged
  by hand.
- **Hits are checked against Postgres:** a hit whose document has no `latest`
  row, or a different content hash, is dropped and logged as an orphan.
- **Filters:** folder (`parents`), tags, and time with exact bounds (`>` stays
  strictly greater).
- **Results cite a revision:** each carries the content hash of the version
  it came from.
- **Elasticsearch for browsing:** folders and titles only. Keyword search
  over chunk text and reranking are left out until an evaluation set shows
  they help.
