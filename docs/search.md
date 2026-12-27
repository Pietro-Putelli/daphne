# Search

`bun run search "…"` and `POST /api/search` take a question and return the
most relevant chunks, each with its document and that document's latest
revision.

**Code:** `src/server/documents/search.ts` (`searchDocuments`),
`src/server/retrieval/search-request.ts` (validation shared by the CLI and the API),
`cli/search.ts`, `src/app/api/search/route.ts`.

```sh
bun run search "how do we fail over the database?" --data-source ops \
  --under runbooks --tags incident --top-k 5
```

```http
POST /api/search
Authorization: Bearer $DAPHNE_API_TOKEN

{ "query": "…", "dataSources": ["ops"], "topK": 16,
  "filter": { "parents": { "in": ["runbooks/"] }, "tags": { "not": ["draft"] },
              "sourceUpdatedAt": { "gte": "2026-01-01T00:00:00Z" } } }
```

Each hit: `score`, `dataSource`, `documentId`, `revisionId`, `title`,
`parents`, `tags`, `sourceUpdatedAt`, `chunkIndex`, `text`. `topK` is 1 to
1024 (default 16). Folder ids end in `/` (`--under runbooks` means
`runbooks/`): the API takes `parents` values as they are, and `runbooks`
without the `/` matches a document or data source of that name, not the
folder. An empty `in` list matches nothing. The query is embedded with
search's own retries (3 attempts of at most 15 s), so a search fails within
about a minute rather than waiting out a rate limit.

**Limits per request:** `dataSources` is required, 1 to 100 names
(duplicates ignored); at most 100 values per `in`/`not` list; a query of at
most 8,000 characters; a body of at most 64 KB. Times are ISO 8601 with a
zone.

## Decisions

- **The API requires a bearer token** (`DAPHNE_API_TOKEN`, at least 32
  characters) and answers 503 when none is configured. There are no users or
  permissions yet, so the token stands in for an access check: whoever has it
  reads every data source. _Revisit:_ with users and data source views.
- **A query is required.** Listing the newest documents without a question
  is browsing's job.
- **Results are flat chunks,** best first, not documents with nested chunks.
- **Neighbouring chunks are not added yet:** nothing reads them before
  answers exist.

- **One query per data source,** results merged by score. Each data source
  has its own graph in Qdrant (see [storage](storage.md)),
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
- **`tags.in` needs one tag of each kind:** tags with the same key
  (`status:open`, `status:blocked`) are alternatives, and so are labels, but
  `priority:p1` with `status:in_review` needs both. `tags.not` drops a
  document with any of its tags. Browsing filters the same way. _Rejected:_
  any of all the tags, which returned every P1 ticket plus everything in
  review; and all of the tags, which finds nothing for two statuses. A tag's
  key is the text before its first `:`
  (see [ingestion](ingestion.md#app-data-records)).
- **Answers keep a copy of what they cite:** an answer stores each cited
  chunk's text with its document and revision id. The citation
  shows the text the answer used even after the document changes or is
  deleted. _Rejected:_ making search return only chunks of the exact latest
  revision; it needs content hashes in point ids and a stricter write order,
  and the copy already guarantees what the reader sees.
- **Browsing comes from Postgres:** folders, titles and tags (see
  [Storage](storage.md#browsing)). Keyword search over chunk text and
  reranking are left out until an evaluation set shows they help.

## Baseline on app data

What search finds today, to compare a change with. It is not a target.
Measured on 2026-12-27 with the 288 questions behind
[`bun run benchmark:seed`](ingestion.md#code), over its 2,401 records (9,356
chunks) in four data sources, `topK` 16:

| Questions about | Questions | Expected documents found | First one is the top result |
| --------------- | --------- | ------------------------ | --------------------------- |
| Slack           | 57        | 53 of 57 (93%)           | 39                          |
| GitHub          | 39        | 32 of 39 (82%)           | 15                          |
| Jira            | 60        | 61 of 66 (92%)           | 50                          |
| Confluence      | 64        | 107 of 134 (80%)         | 44                          |
| Several apps    | 24        | 59 of 79 (75%)           | 23                          |
| Metadata        | 44        | 44 of 44                 | 38                          |
| All             | 288       | 356 of 419 (85%)         | 209                         |

- **19 questions found none of their documents.** Most describe the document
  without its own words: "preset group sizes" for a pull request about a
  "stepped batching policy". Another document on the same topic then scores
  higher. In 12 of them the right document is among the first 35.
- **The 13 questions that need a full list** ("across all incident postmortems, …") find
  64% of it: their 16 chunks come from only 6 to 14 documents.
