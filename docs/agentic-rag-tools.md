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

`semantic_search`, `find_documents` and `find_tags` take `tags`, a filter on
documents. A document passes when it has at least one of the tags given of each
kind, written exactly the same. So `["customer:Nimbus Health", "status:Closed",
"status:Resolved"]` keeps the tickets of Nimbus Health that are closed or
resolved ([why](search.md#decisions)). Labels, which have no kind, count as one
kind together. Below the results, the tool gives hints for a better filter: see
[Finding the right tag](#finding-the-right-tag).

## The tools

### `semantic_search`

- **Input:** `query` (a full sentence); `under?` (a data source, folder or
  document id); `tags?`; `updatedAfter?` (a day, `2026-01-10`: documents whose
  updated date is later, in UTC).
- **How:** embeds the query and searches the chunks in Qdrant, keeping only
  hits from each document's latest revision. A step's searches share 16
  chunks, `ceil(16 / searches)` each. Hits are grouped by document,
  documents ordered by their best chunk, chunks in document order, with
  `[…]` where text was skipped. `under` with a document id searches inside
  that one document: every chunk's `parents` start with its own document id,
  so the folder filter works for documents too.
- **Looking for a later document:** results are ordered by meaning, so a newer
  document can lose its place to older ones that say nearly the same. After
  finding a runbook updated on 2026-01-10, the model can repeat the search with
  `updatedAfter: "2026-01-10"`, which leaves out the runbook and everything
  older. The updated date is when the file last changed, and files imported
  together share one, so an empty result says that it doesn't prove that
  nothing changed.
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

- **Input:** `title?`, `under?`, `tags?`, `limit?` (1–50, default 20);
  `offset?` to continue.
- **How:** looks up latest revisions in Postgres. `title` matches part of a
  title in any case, or a close spelling (`falover` finds "failover"):
  titles containing it first, then the closest spellings. Without `title`,
  documents are sorted by title.
- **Output:** one line per document, no ref, because a title is not
  evidence:
  `engineering-handbook/runbooks/incidents/database-failover.md | Runbook: Postgres primary failover | updated 2026-12-22 | tags: runbook, postgres, incident`

  While more documents match, a footer gives the number of all of them and
  where to continue. The first 20 of 101 matches end with
  `[Documents 1–20 of 101. Continue with offset 20, or narrow with title, under or tags.]`.
  No footer means the list has reached the end. An `offset` past the last
  match is an error.

### `find_tags`

- **Why:** it shows the model which tags exist, before it filters by one. See
  [Finding the right tag](#finding-the-right-tag) for an example.
- **Input,** all optional:
  - `query`: what to look for. Without it, the tool lists the kinds of tags.
  - `under`: a folder or data source. Looks only at the documents in it.
  - `tags`: looks only at the documents that have these tags. For example,
    `{"query":"status","tags":["customer:Nimbus Health"]}` gives the statuses of
    that customer's tickets: In Progress (4) and Resolved (3).
- **How:** compares the query with every tag by its letters, not its meaning.
  Case, spaces and punctuation don't count. The query can be:
  - a kind, the part of a tag before the `:`: `customer` finds every
    `customer:…` tag;
  - a value, or part of one: `health` finds `customer:Nimbus Health`;
  - the start of a whole tag: `customer nim` finds `customer:NimbusDocs`;
  - a misspelled value: `nimbus helth` finds `customer:Nimbus Health`.
- **Order:** first the tags whose value is exactly the query, then those whose
  kind is, then the closest. Equally close tags go by how many documents have
  them.
- **Output:** one tag per line, with the number of documents that have it.
  Without a query, one kind per line. At most 50 lines, and no refs.
- **Code:** `findTags` and `listTagKeys` in `src/server/documents/browse.ts`.
- **Cost:** every lookup reads the tags of all documents in scope, and so does
  the check behind [the hints](#the-hints), on every call with `tags`. It takes
  about 20 ms for 2,401 documents. For 96,000, the same ones copied 40 times, it
  takes about 0.1 s, but 0.75 s without a query, which sorts every tag of every
  document to count the kinds. A table of tags would avoid it.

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
| guesses a tag that exists: a search with `customer:Nimbus Health` and `status:Closed` | no documents, and **hints**: the other statuses                                    |
| guesses a tag that doesn't: a search with `customer:Nimbus Health` and `status:Done`  | no documents, and **hints**: `status:Done` doesn't exist, and the real statuses    |

### How "closed" leads to `status:Resolved`

No code knows that Resolved means closed. The model can tell, once it sees that
the tag exists, so all the code has to do is show it. This is the longest way
there, when the model starts from the user's own word. The calls are an example;
the outputs are real, cut at each `…`.

1. **It looks up "closed".** `findTags` compares letters, so it finds Closed and
   not Resolved. The call has no `tags` to check, so there are no hints.

   ```
   find_tags {"query":"closed","under":"jira/"}

   "status:Closed" (15)
   ```

2. **It filters by that tag,** and nothing matches. But this call has `tags`, so
   `getTagHints` runs: `checkTags` returns the other tags of the same kind, and
   the hints name them.

   ```
   find_documents {"under":"jira/","tags":["customer:Nimbus Health","status:Closed"]}

   No matching documents. …
   [Also in the documents, not in your filter: … "status:In Progress" (438), … "status:Resolved" (101), … Add those that mean what the user asked. …]
   ```

3. **It chooses.** Here "closed" and Resolved are matched, by the model alone: it
   reads the list and can tell that Resolved means closed too. The prompt asks it
   to give every tag of a kind that means what the user asked.
4. **It filters by both tags,** and finds the three tickets. The code matches the
   exact tags: `find_documents` in Postgres (`findDocuments`), `semantic_search`
   in Qdrant (`searchDocuments`).

   ```
   find_documents {"under":"jira/","tags":["customer:Nimbus Health","status:Closed","status:Resolved"]}

   … | SUP-1000007: Short-lived SSE disconnects … | … | tags: status:Resolved, …
   … | SUP-1666666: Sustained 5xx elevation … | … | tags: status:Resolved, …
   … | SUP-180300: Persistent 5xx pulses … | … | tags: status:Resolved, …
   ```

Two ways are shorter:

- **It guesses `status:Closed`** without looking it up, and starts at step 2.
- **It looks up the kind,** with `find_tags {"query":"status"}`. That lists every
  status, Resolved too, so it goes straight to step 3. Only the kind alone does
  this: "status:closed" finds the same as "closed".

_Limits:_ the hints name at most 10 tags, the most used of the kind, then "and
more". In a kind with over 30 tags, such as customers, and among labels, which
have no kind, they name only tags spelled alike. There the model has to try other
words with `find_tags`. We haven't tested how reliably a real model does step 3.

### The hints

A tool that is given `tags` searches with them, whatever they are, and ends its
output with what `getTagHints` (`src/server/answers/tools/tag-filter.ts`) says
about them:

- **Tags that don't exist.** On its own, an empty result reads as "there are
  none".
- **Related tags that the filter left out.** Without them, the results for
  `status:Closed` look complete while most closed tickets are `status:Resolved`.
- **Related** are the other tags of the same kind: all of them when the kind has
  at most 30, else those spelled alike. For a tag that doesn't exist, they are
  also the tags of other kinds spelled alike.
- **Their order:** first the same value, then the same kind, then other kinds;
  within each, the closest spelling, then the most used. The tags of the filter
  take turns, so that none of them fills the list.
- **Nothing is added to the filter by itself:** "Asha Patel" is one letter from
  "Aisha Patel", as "NimbusHealth" is from "Nimbus Health", and only one of the
  pairs is the same.
- **Tags in these lines are JSON strings.** A document can have any text as a
  tag, and in quotes it can't pass for a note from the application.

With `customer:Nimbus Health` and `status:Done`, which doesn't exist:

```
No matching documents. A document must have a tag of every kind you give.
[No document here has the tag "status:Done". Call find_tags, or search without tags.]
[Also in the documents, not in your filter: "customer:NimbusHealth" (4), "status:In Progress" (438), "customer:NimbusHealth AI" (1), "status:Resolved" (101), "status:Triage" (40), "status:Closed" (15), "status:New" (5), "status:Waiting on Customer" (3). Add those that mean what the user asked. The counts ignore your other tags.]
```

## Decisions

### `read_document`: offsets in footers and grep matches

- **Why:** the model reaches a match or the next slice in one call instead of
  paging; bare grep lines would leave it guessing where to read.
- **Why literal grep:** a regular expression written by the model could hang
  the process.
- **Cost:** each call downloads the processed text again.
