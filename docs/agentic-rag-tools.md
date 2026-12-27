# Agentic RAG tools

What the model can call while it answers a question: the rules every tool
follows, each tool in detail, and how the model finds the right tag to filter
by. [Agentic RAG](agentic-rag.md) covers the loop that runs them, and how an
answer [cites](agentic-rag.md#citations) the refs they show.

## Rules for every tool

Ids are `<data source>/<path>`: `ops/runbooks/failover.md` is a document,
`ops/runbooks/` a folder, `ops/` a data source. A conversation's data
sources are fixed when it starts, and every tool reads only those:
arguments can narrow the scope, never widen it, and `parseId` is the only
place model input becomes a data source. Invalid input, an id outside the
scope or a failure comes back as an errored result with a short reason the
model can act on; details go only to the log. A call still running after 60
seconds fails the same way. `read_document`, `find_documents`, `find_tags` and
`list_folder` return at most 8,000 characters, footer included. A `<document>`
tag inside a document's text shows as `‹document>`, so the text can't end its
own block or start another.

## The tools

### `semantic_search`

- **Input:** `query` (a full sentence); `under?` (a data source, folder or
  document id); `tags?` (at least one tag of each kind given, as in
  [search](search.md#decisions)).
- **Tags are checked first,** as in `find_documents` and `find_tags`: see
  [Finding the right tag](#finding-the-right-tag).
- **How:** embeds the query and searches the chunks in Qdrant, keeping only
  hits from each document's latest revision. A step's searches share 16
  chunks, `ceil(16 / searches)` each. Hits are grouped by document,
  documents ordered by their best chunk, chunks in document order, with
  `[…]` where text was skipped. `under` with a document id searches inside
  that one document: every chunk's `parents` start with its own document id,
  so the folder filter works for documents too.
- **Output:** one block per document, tagged with its citation ref:

```
<document ref="r6u" id="architecture-decisions/0002-use-qdrant-for-vector-search.md"
          title="ADR 0002: Use Qdrant for vector search" updated="2026-12-22" tags="adr, search, qdrant">
## Decision
Use Qdrant, self-hosted, one collection per embedding model. …
</document>
```

### `read_document`

- **Input:** `id`; then either `offset?` (characters, default 0) or `grep?`
  (literal text, up to 200 characters). Both together is an error.
- **How:** reads the latest revision's processed text, the same text its
  chunks were cut from, in one block with one ref.
- **Slices:** from `offset`, as much as fits in 8,000 characters. A slice
  ends after a line break when one falls in its last fifth, and never splits
  a character. The footer says where to continue:
  `[Characters a–b of N. Continue with offset b.]`, or
  `[End of document: 3384 characters.]`.
- **Grep:** every line containing the text, ignoring case, across the whole
  document. Each match carries the offset where its line starts, so passing
  it back as `offset` reads from that line in one call. A line over 300
  characters is cut around the match.

```
read_document {"id":"engineering-handbook/runbooks/incidents/database-failover.md","grep":"replica"}

<document ref="r6u" id="engineering-handbook/runbooks/incidents/database-failover.md" …>
L24 (offset 926): Before promoting a replica, make sure nothing can still write to the old
L38 (offset 1430): ## 3. Promote the replica
L39 (offset 1456): Pick the replica with the smallest replication lag. The dashboard lists lag
…
</document>
[9 matching lines.]
```

The other grep footers are `[Showing k of m matching lines; use a more
specific grep.]` and `[No line contains "…".]`. A document deleted since it
was found returns `No document …; it may have been deleted.`

### `find_documents`

- **Input:** `title?`, `under?`, `tags?`, `limit?` (1–50, default 20).
- **How:** looks up latest revisions in Postgres. `title` matches part of a
  title in any case, or a close spelling (`falover` finds "failover"):
  titles containing it first, then the closest spellings.
- **Output:** one line per document, no ref, because a title is not
  evidence:
  `engineering-handbook/runbooks/incidents/database-failover.md | Runbook: Postgres primary failover | updated 2026-12-22 | tags: runbook, postgres, incident`

### `find_tags`

- **Why:** it shows the model which tags exist, before it filters by one. See
  [Finding the right tag](#finding-the-right-tag) for an example.
- **Input:** `query?`, `under?`, `tags?` (only tags of documents with these).
- **How:** compares letters in Postgres (`findTags` in
  `src/server/documents/browse.ts`), ignoring case, spaces and punctuation. A
  tag matches when its value has the query in it, when it starts with the
  query, when its value is a close spelling, or when the query names its kind
  ("customer"). An equal value comes first.
- **Output:** up to 50 tags, each with the number of documents that have it:
  `"status:Resolved" (101)`. Without a query, the kinds of tags, one per line:
  `"customer": 363 tags, 448 documents, e.g. "customer:BrightCart"`. No refs.
- **Cost:** every lookup reads the tags of all documents in scope: 15 to 20 ms
  for 2,401 documents, about 170 ms for 96,000. A table of tags would avoid it.

### `list_folder`

- **Input:** `folder?` (a folder or data source root; omitted, it lists the
  data sources); `after?` to continue.
- **Output:** `Folders:` (up to 200), then `Documents:` 20 per page, as in
  `find_documents`, then `[More: call again with after="…"]` while there are
  more. No refs.

### `open_ref`

- **Input:** `ref`, one shown earlier in the conversation; `find?`, words to
  look for, or `offset?`.
- **How:** reads the text saved in `sources` when the ref was first shown,
  never the document as it is now. `find` is literal, and ignores case, curly
  quotes and how the words are spaced or wrapped.
- **Output:** a block under the same ref, at most 8,000 characters. With
  `find`, about 1,000 characters around each of the first matches, at most five
  excerpts, then `[Matches: 3.]`.
  Without it, the passage, in slices when it is longer:
  `[Characters 0–7167 of 32006 in this passage. Continue with offset 7167, or use find.]`
  An unknown ref returns `No ref "zzz" in this conversation.`, and an `offset`
  past the end is an error too.

## Finding the right tag

Documents bring any tag (see [ingestion](ingestion.md#app-data-records)), and no
list of them exists to show the model. It can look tags up with
[`find_tags`](#find_tags), and every tool that takes `tags` checks them, in case
it guessed.

Example: "Which Nimbus Health tickets are closed?" In Jira three are,
and each is tagged `status:Resolved`, not `status:Closed`.

| The model…                                                                            | It gets                                                                            |
| ------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------- |
| doesn't know which kinds of tags exist: `find_tags {"under":"jira/"}`                 | one line per kind: `"status": 6 tags, …`, `"customer": 363 tags, …`                |
| knows the kind, not its values: `find_tags {"query":"status","under":"jira/"}`        | `"status:In Progress" (438)`, `"status:Resolved" (101)`, `"status:Closed" (15)`, … |
| misspells a name: `find_tags {"query":"nimbus helth"}`                                | `"customer:Nimbus Health" (7)`, `"customer:NimbusHealth" (4)`                      |
| asks for a value, not its kind: `find_tags {"query":"closed"}`, or `"status:closed"`  | `"status:Closed" (15)` and others spelled like it, not `status:Resolved`           |
| guesses a tag that exists: a search with `customer:Nimbus Health` and `status:Closed` | no documents, and a **note** with the other statuses                               |
| guesses a tag that doesn't: a search with `customer:Nimbus Health` and `status:Done`  | a **refusal** with the real statuses; nothing is searched                          |

### How "closed" leads to `status:Resolved`

The model makes this match, not the code: no function, embedding or list says
that Resolved means closed. The code only shows the model the tags that exist.

1. **The code lists the statuses,** in one of two ways:
   - The model asks, with `find_tags {"query":"status"}`. `findTags` returns the
     tags of that kind. It must ask for the kind alone: "closed" and
     "status:closed" only find tags spelled like "closed".
   - The model guesses, and searches with `status:Closed`. `getTagHints` calls
     `checkTags`, which returns the other tags of the same kind, and the result
     names them.
2. **The model chooses.** Reading the list, it can tell that Resolved means
   closed too. The prompt asks it to give every tag of a kind that means what
   the user asked.
3. **The code filters by exact tag.** A new search with `status:Closed` and
   `status:Resolved` finds the three tickets. `semantic_search` filters in
   Qdrant (`searchDocuments`), `find_documents` in Postgres (`findDocuments`).

| Function      | Runs when                                    | Returns                                                     |
| ------------- | -------------------------------------------- | ----------------------------------------------------------- |
| `findTags`    | `find_tags` has a `query`                    | tags spelled like the query, or of the kind it names        |
| `listTagKeys` | `find_tags` has no `query`                   | the kinds of tags, with counts                              |
| `getTagHints` | any tool is given `tags`, before it searches | the refusal or the note, as text for the model              |
| `checkTags`   | `getTagHints` calls it                       | for each tag given: whether it exists, and its related tags |

`getTagHints` is in `src/server/answers/tools/tag-filter.ts`, the others in
`src/server/documents/browse.ts`.

_Limits:_ a hint names at most 10 tags, the most used of the kind, then "and
more". In a kind with over 30 tags, such as customers, and among labels, which
have no kind, it names only tags spelled alike. There the model has to try other
words with `find_tags`. We haven't tested how reliably a real model does step 2.

### The hints: refusal and note

- **Refusal:** when no tag given of some kind exists, no document can match. On
  its own, an empty result reads as "there are none".
- **Note:** otherwise the search runs, and the last line names related tags that
  the filter left out. Without it, the results for `status:Closed` look complete
  while most closed tickets are `status:Resolved`.
- **Related** are tags spelled alike, then all others of a kind with at most 30,
  the most used first.
- **Nothing is added to the filter by itself:** "Asha Patel" is one letter from
  "Aisha Patel", as "NimbusHealth" is from "Nimbus Health", and only one of the
  pairs is the same.
- **Tags in these lines are JSON strings.** A document can have any text as a
  tag, and in quotes it can't pass for a note from the application.

The refusal, then the empty result with its note:

```
No document here has the tag "status:Done". Closest: "status:In Progress" (438), "status:Resolved" (101), "status:Triage" (40), "status:Closed" (15), "status:New" (5), "status:Waiting on Customer" (3).
Of your tags, these exist: "customer:Nimbus Health".
Nothing was searched. Try again with the tags that fit, call find_tags, or search without tags.

No matching documents. A document must have a tag of every kind you give.
[Also in the documents, not in your filter: "customer:NimbusHealth" (4), "status:In Progress" (438), "customer:NimbusHealth AI" (1), "status:Resolved" (101), "status:Triage" (40), "status:New" (5), "status:Waiting on Customer" (3). Add those that mean what the user asked. The counts ignore your other tags.]
```

## Decisions

### `read_document`: offsets in footers and grep matches

- **Why:** the model reaches a match or the next slice in one call instead of
  paging; bare grep lines would leave it guessing where to read.
- **Why literal grep:** a regular expression written by the model could hang
  the process.
- **Cost:** each call downloads the processed text again.
