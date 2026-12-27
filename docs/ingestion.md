# Ingestion

How a file in the source bucket becomes chunks ready to store: change
detection, parsing, chunking and embedding. Where the chunks and revisions
are stored, and how they are indexed, is in [storage](storage.md).

```
S3 object
  → new or changed?            ETag against the latest revision in Postgres
  → parse into a section tree  Markdown, plain text, PDF, app records
  → split into chunks          at most 512 tokens, each with its headings
  → embed                      text-embedding-3-large, 1536 dimensions
  → store                      Qdrant first, then Postgres (see storage)
```

## Code

| Concept                     | Where                                             |
| --------------------------- | ------------------------------------------------- |
| Source bucket access        | `src/server/storage.ts`                           |
| Ingest worker               | `src/server/ingest/run.ts`, `cli.ts`              |
| File → section tree         | `src/server/ingest/` (PDFs: `pdf.ts`, Tika)       |
| App data: records           | `src/server/ingest/record.ts`                     |
| Tag keys                    | `src/server/documents/tags.ts`                    |
| Section tree, title section | `src/server/documents/sections.ts`                |
| Tokenizer, splitter         | `src/server/documents/tokens.ts`, `splitter.ts`   |
| Embedding                   | `src/server/documents/embedder.ts`                |
| Upsert and delete           | `src/server/documents/writes.ts`                  |
| Tests                       | `tests/server/ingest/`, `tests/server/documents/` |

Debug commands: `bun run sections <path>` prints section trees;
`bun run chunks <path> [--max-chunk-size N]` prints chunks;
`bun run document upsert <data source> <file> [--document-id <path>]` and
`bun run document delete <data source> <document id>` write or delete one
document without uploading the file (needs `OPENAI_API_KEY`, and the bucket
for its processed text).

`bun run benchmark:seed [--per-app N] [--dry-run]` fills the bucket with app
data from a mock company,
[EnterpriseRAG-Bench](https://github.com/onyx-dot-app/EnterpriseRAG-Bench):
Slack threads, pull requests, Jira tickets and Confluence pages, as
[records](#app-data-records). It takes the 402 items that 288 of the
benchmark's questions need, and N others per app (default 500). The first run
downloads the benchmark's files, about 210 MB on disk in `dev/benchmark/`.
Ingesting the default 2,400 records embeds about 3.7 million tokens, about
$0.50.
`cli/dev/benchmark-records.ts` holds the mapping, and a date it can't read stops
the command before it uploads anything. Tags keep the apps' own words.

## Source files

- **One S3 bucket per environment,** also in development. A file's key is
  `sources/<data source>/<path>`: the first folder under `sources/` is the
  data source, the rest is the document's path (`document_id`). Ingest lists
  only `sources/`; `processed/` holds the text it extracted (see
  [storage](storage.md#processed-text)). Move a bucket laid out without
  `sources/` before the first ingest: one that lists nothing there deletes
  every document.
- **Credentials come only from the AWS SDK's default chain** (a profile
  locally, a role on AWS), never from `.env` files or code.

## The ingest worker

`bun run ingest [--data-source X] [--watch]` scans the bucket, compares it
with Postgres and processes what changed.

- **A re-runnable job, no workflow engine in v1.** Every step is idempotent,
  so re-running the job is the retry.
  - _Later:_ Temporal, once uploads must be processed within seconds or
    work must spread across machines.
- **One run at a time, by hand.** Two overlapping runs could write the same
  document at once; nothing prevents it in v1. _Rejected:_ a Postgres
  advisory lock: Temporal will give one writer per source through fixed
  workflow ids, so the lock would be temporary code.
- **Change detection by ETag and LastModified** against the latest
  revision: unchanged objects are skipped without downloading. LastModified is
  also the document's update time.
- **A [record](#app-data-records) is compared by ETag alone.** Its update time
  is the `updatedAt` inside it, so the same bytes are the same record whenever
  they were uploaded. _Rejected:_ storing S3's time as well, in a column that
  would need rewriting each time the same bytes are uploaded again. _Cost:_ a
  record put back to its earlier bytes right after a write of newer ones
  failed halfway counts as unchanged, and search keeps the newer text until
  the record changes or `rechunk` runs. After a delete that failed halfway,
  search finds none of it until [`reconcile`](storage.md#repair) runs.
- **Skipped keys:** keys directly under `sources/`, hidden files and
  folders (`.name`), unsupported extensions and invalid paths: an empty, `.`
  or `..` part, or a `"`, `<`, `>` or control character, which could break the
  tags that show ids to the model. Text files over 5 MB and PDFs over 50 MB
  are reported too large without downloading; any document whose extracted
  text exceeds 5 MB is too large as well.
- **One write per file at a time** within a process: an attempt that timed
  out can't be cancelled, so the run waits for it to finish before it
  returns, and the next `--watch` run starts only after it.
- **Bounded concurrency** (`INGEST_CONCURRENCY`, default 4), so a large
  bucket doesn't flood the embedding API.
- **Each file is tried 3 times** (waiting 1 s, then 4 s) before it is
  reported failed; the next run tries it again.
- **Deletions come last,** and only after the whole listing succeeded: a
  document whose key wasn't listed is checked with `HeadObject` first, so a
  key written during the listing is never deleted.
- **A file that no longer parses or is too large** (now empty, invalid
  UTF-8, invalid front matter, an invalid record, an encrypted or broken PDF,
  a scan with OCR off, headings too long, over a size cap) is reported, and
  its previous revision stays searchable. _Revisit:_ treating it as a deletion.
- **`--watch` remembers unreadable versions:** a file reported not parsed
  or too large is counted again, without downloading or parsing it, until
  its ETag or LastModified changes. A PDF Tika timed out on would otherwise
  go back to Tika every minute. The memory lasts as long as the process;
  `rechunk` ignores it.
- **`--watch` polls the bucket** every 60 s. _Rejected:_ S3 events, which
  don't exist locally.
- **A report per run:** created, updated, metadata-only, unchanged, deleted,
  skipped, not parsed, too large and failed, plus one line per key that
  wasn't unchanged. One failed file never stops the run. Exit code 1 when
  any file failed.

## Parsing: section trees

Every format becomes the same structure, `{ prefix, content, sections }`. A
prefix is a heading: the splitter repeats it at the start of every chunk
below it. The splitter never needs to know the original format.

### A tree, not flat text

- **Chose:** keep the document's structure as a tree of headings and blocks.
- **Why:** a chunk about "step 3" means nothing without its path ("Runbook:
  Postgres failover › Promote the replica"). The tree also gives the splitter
  natural places to cut.
- **Rejected:**
  - _Flat text cut into windows:_ chunks lose their headings and are cut
    mid-section.
  - _One chunk per heading:_ sizes vary from a line to pages.
- **Cost:** one parser per format.

### `#` and `##` open sections; deeper headings stay in the text

- **Why:** every level becomes a prefix repeated in each chunk. Two levels
  plus the title cost at most three eighths of a chunk; deeper levels would
  crowd out the text. `###` sections are usually short and pack well with
  their neighbours.
- **Rejected:** _all six levels._
- **Revisit when:** long documents have large `###` sections that keep
  getting cut.

### Each block is its own leaf

Each paragraph, list, table or code block is a leaf, and so is each
paragraph of a plain-text file. The splitter packs whole blocks into chunks
and cuts inside one only when that block alone is too big.

### The title starts every chunk

- **Chose:** a `$title: …` line, then `$author: …` and `$created: …` when
  known, head every chunk. Only [records](#app-data-records) say when they
  were created. The title comes from front matter, else the first `#`
  heading, else the file name; a `#` heading equal to the title is not
  repeated.
- **Left out on purpose:** the update time. It would change every chunk's
  text whenever the file changes, forcing every chunk to be embedded again.
- **Note:** the title line is part of every chunk's text and hash, so a
  title change re-embeds the document.
- **Cost:** the three lines count as one heading. Over
  [64 tokens](#headings-capped-at-64-tokens-each) together, it is cut on every
  chunk but the first, which loses the author and date there.

### Front matter: only title, tags and author

- **A document's tags come only from front matter** (`tags: [ops, database]`).
  Plain-text files have none, and nothing infers tags from the text. App data
  brings its own, in its [record](#app-data-records).
- **Why:** values with the wrong type are rejected with a reason rather than
  silently ignored, and nothing unvalidated reaches search payloads.

### App data: records

**Code:** `src/server/ingest/record.ts`; tag keys:
`src/server/documents/tags.ts`.

- **Chose:** one item of an app (a Slack thread, a pull request, a ticket, a
  page) is one file, `sources/<app>/<folder>/<id>.record.json`, in one format
  for every app. Any other `.json` file is skipped.

  ```json
  {
    "title": "INT-4928: Badge readers return 500",
    "author": "Maya Chen",
    "createdAt": "2026-03-10T00:00:00Z",
    "updatedAt": "2026-03-13T00:00:00Z",
    "tags": ["status:In Progress", "priority:P1", "Badge"],
    "body": "Markdown, or null",
    "messages": [
      { "author": "Priya Nair", "at": "2026-03-11 09:24", "text": "Plain text" }
    ]
  }
  ```

- **What changes goes in tags, not in the text.** A tag can be filtered by, and
  changing it embeds nothing. A chunk's hash covers its text: a status there
  would embed its chunk again each time it moved, and one beside the title
  every chunk. The creation date is in the text because it never changes.
- **Each message is a section** headed `>> Priya Nair [2026-03-11 09:24]:`, so
  every piece of a long message says who wrote it. Its text isn't read as
  Markdown: a `#` or `*` is what the author typed.
- **A message's `author` can be null,** when the app names nobody, as GitHub
  does for a deleted account. The message is kept, headed
  `>> Unknown author [2026-03-11 09:24]:`. Without a heading it would read as
  part of the message above it, and leaving it out would hide it from answers.
- **A page's first heading stays,** unless it repeats the title. A Markdown
  file's first `#` heading is its title, but a record has its own, so
  `# Summary` at the top of a page is part of the page.
- **Any tag is accepted, as the app writes it:** `status:Waiting on Customer`,
  `Contract tier:Gold`, `Badge`. A tag's key is the text before its first `:`,
  ignoring case. A tag without one is a label. There is no list of keys or
  values, so a field that only one customer has can be filtered by too. A tag is
  stored on one line, without outer or double spaces, and cut at 512 characters.
  _Cost:_ the apps' words differ, so a filter on `status:Resolved` misses the
  tickets that are `status:Closed`. Whoever filters must give both. The answer
  tools [say which exist](agentic-rag-tools.md#finding-the-right-tag); the API and
  `bun run search` don't, and a tag that doesn't exist finds nothing there.
- **`createdAt` and `updatedAt` can be null,** when nobody knows them. The
  text then has no `$created` line, and the time the file was uploaded when it
  was ingested stands in for the update time.
- **Every field must be present,** so a misspelled one is reported, not lost.
  A reason names the field and its position, never its text.
- **Rejected:**
  - _Embedding the JSON:_ field names and brackets take tokens and say nothing
    about the content.
  - _Converting to Markdown files:_ no place for dates, and `#`, `*` or `_` in
    a message would be read as formatting.
  - _One parser per app:_ ties ingest to each app's field names.
  - _One list of tag keys and values for every app:_ each connector would need
    a mapping to it, a customer's own fields would be refused, and the app's
    own word would be lost: "Waiting on Customer" became `status:blocked`.

### Plain text: no guessed headings

- **Rejected:** _guessing headings_ from all-caps lines or numbering. A false
  positive would put a random line at the top of every chunk below it.
- **Cost:** plain-text chunks carry only the title.

### Libraries

- **Chose:** the `mdast` family (`mdast-util-from-markdown`, GFM and front
  matter extensions). It gives a syntax tree and writes Markdown back from
  it.
- **Rejected:**
  - _Regular expressions for headings:_ break on `#` inside code blocks.
  - _`marked` or `markdown-it`:_ built to render HTML; we need the tree and
    Markdown back.

### Encoding

Files must be valid UTF-8; an invalid file is reported, not indexed with
replacement characters. A byte-order mark is stripped and Windows line
endings are normalised. A JSON escape in a [record](#app-data-records) can hold
NUL, which Postgres refuses, or half an emoji, which Qdrant refuses. A run of
NULs, or half an emoji, becomes one `�`, so that a character doesn't keep the
whole item out.

### PDFs: Apache Tika

**Code:** `src/server/ingest/pdf.ts`; Tika runs in compose (`tika`,
`tika-config.xml`).

- **Chose:** Tika's HTML handler (`PUT /tika/html`, JSON response). Each
  `<div class="page">` with text becomes one section headed
  `$pdfPage: n/N`, so citations can name the page. `N` counts every page,
  blank ones included. Tika doesn't recover headings, so pages are flat.
- **Title:** the PDF's own `dc:title` when it has one, else the file name.
- **OCR:** off by default (`X-Tika-PDFOcrStrategy: no_ocr`). A scan then has
  no text and is reported "no text extracted", not indexed empty. Turn it on
  per data source with `bun run data-source <name> --ocr on` (`auto`: only
  pages without a text layer are OCR'd, by Tesseract). Files already
  ingested are re-read by `bun run rechunk`; a scan that was never indexed
  is picked up by the next ingest.
- **Limits:** PDFs up to 50 MB, checked on the download too. Ingest waits
  at most 5 minutes for Tika's answer. Tika sets no limit of its own: with
  `noFork` it ignores `X-Tika-Timeout-Millis`, so a parse cut off by ingest
  keeps one Tika thread busy until it finishes or Tika restarts. A timeout or
  an HTTP error from Tika (encrypted, broken file) is reported as "text
  extraction failed"; Tika unreachable is retried twice (1 s, then 4 s) and
  then fails the file.
- **Known limits:** tables and multi-column layouts come out flattened;
  repeated headers and footers add noise; Tesseract is slow and makes
  mistakes ("RoLLback" for "Rollback" in the sample scan).
- **Rejected:** _a hosted OCR model returning Markdown:_ better headings and
  tables, but a cost per page and the content leaves our infrastructure.

## Chunking

The splitter turns a section tree into chunks of at most 512 tokens, each
starting with its title and heading path:

1. Count the tokens of every heading and block.
2. A section that fits whole becomes one chunk.
3. Otherwise its children are packed, in order, into as few chunks as fit.
4. A single block too big for a chunk is cut into equal pieces, at sentence
   ends or line breaks when one is close.
5. Chunks that are only whitespace are dropped.

Each chunk is `{ chunkIndex, text, chunkHash, tokenCount }`. `chunkIndex` is
the chunk's position in its document (0, 1, 2…), not a byte offset.

### Structure-aware packing

- **Rejected:**
  - _Fixed-size windows with overlap:_ cut mid-sentence, store the overlap
    twice (more vectors, duplicate hits), and lose the headings.
  - _Recursive character splitters:_ count characters instead of tokens and
    don't carry headings into each chunk.
- **Cost:** more code than a window splitter.

### 512 tokens by default, stored per data source

- **Why 512:** small enough that a vector stays about one topic, big enough
  for a full procedure step with its headings; several hits still fit in an
  answer prompt.
- **Rejected:**
  - _256:_ more chunks, and headings take a larger share of each.
  - _1024 or more:_ one vector averages several topics, so precision drops.
- **Stored per data source** (`data_sources.max_chunk_size`, 64–2048,
  default 512), as the reference stores it in each data source's config:
  every machine reads the same value, so sizes can't mix within a data
  source. Change it with `bun run data-source <name> --max-chunk-size N`,
  then `bun run rechunk --data-source <name>`. _Rejected:_ a constant in code
  (one size for every data source, and no way to try another on a scratch
  data source); an environment variable (machines could disagree).
- `bun run chunks --max-chunk-size N` still overrides it for experiments.
- **Revisit when:** search evaluation shows chunks missing context.

### Tokens counted with the model's own tokenizer

- **Chose:** `cl100k_base`, the tokenizer of `text-embedding-3-large`,
  through `js-tiktoken`. It is plain JavaScript, with no native build. Text
  that looks like a special token (`<|endoftext|>`) is ordinary text.
- **Rejected:** _estimating from characters (≈4 per token):_ wrong for code
  and for languages other than English.

### Equal pieces, cut at sentence ends

- **Chose:** an oversized block is cut into pieces of equal size, not
  512 + 512 + a small stub. Each cut then moves back to the nearest sentence
  end or line break, at most a quarter of the piece back; a cut never moves
  past the limit. The cut goes after a line break, so the next piece starts
  a line, and a list number such as `2.` is not a sentence end. When no
  sentence end is close (a table, a long URL), the cut stays at the token. A
  cut never splits a character.
- **Rejected:**
  - _Cutting at exactly 512:_ a tiny last piece, and cuts mid-sentence.
  - _A sentence-splitting library:_ language rules and another dependency.
- **Cost:** some pieces are a little shorter, so slightly more chunks.

### Token counts are summed, not re-counted

- **Chose:** each heading and block is counted once, and a chunk's count is
  the sum of its parts.
- **Accepted trade-off:** tokens can merge where two parts meet, so encoding
  the finished chunk may differ by a token or so. The embedding model
  accepts 8,191 tokens; re-counting every chunk would buy nothing. On the
  sample documents, re-counting gives exactly the summed numbers.

### Headings capped at 64 tokens each

- **Chose:** a heading longer than an eighth of a chunk is cut, ends in
  `...`, and the rest moves into the text. Title, `#` and `##` then take at
  most 192 tokens. A heading over the cap only by its line break is kept
  whole.
- **Safety check:** a document whose headings take half a chunk or more is
  rejected (`headings-too-long`). Only a tree deeper than title, `#` and
  `##` could reach it.

### `chunkHash`: SHA-256 of the text, from `node:crypto`

- **Why:** the [embedding cache](#embedding-cache) reuses the vector of any
  chunk whose text hasn't changed, so the hash covers the text only: a tag
  change keeps every vector.
- **Rejected:**
  - _BLAKE3:_ faster, but needs a package; hashing time is nothing next to
    an embedding call.
  - _Bun's own hasher:_ ties the code to Bun; `node:crypto` runs anywhere.

### How to check

- `bun test tests/server/documents`: packing, heading paths, sentence cuts,
  characters kept whole, the heading cap and `headings-too-long`.
- `bun run chunks dev/sample-docs`: every chunk is at most 512 tokens and
  starts with its `$title:` line.
- `bun run chunks dev/sample-docs --max-chunk-size 64`: packing, equal cuts
  and heading paths at a small scale.

## Embedding

### One model: `text-embedding-3-large` at 1536 dimensions

- **Chose:** the large model only, shortened to 1536 dimensions: one
  collection, one tokenizer.
- **Why 1536:** half the memory of the full 3,072 for a small loss in
  retrieval quality.
- **Rejected:** _`text-embedding-3-small`:_ about six times cheaper and
  faster, but weaker retrieval.
- **Revisit when:** embedding cost matters more than retrieval quality.

### Batches with retry

Chunks are embedded in batches of 128 (128 × 2,048 tokens, the largest chunk
size, stays under the API's 300,000-token per-request limit), one batch at a
time. Rate limits, server errors and timeouts are retried up to six attempts.
Each retry waits as long as the response's `retry-after` asks; with no
`retry-after`, 0.5 s, doubling each time. A random extra of up to one step
(jitter) keeps callers refused together from retrying together. A
`retry-after` over 60 s (a long-window limit, such as a daily one) fails at
once: ingest retries the file on its next run. Search embeds its query with
less patience: 3 attempts of at most 15 s each, and a `retry-after` over 5 s
fails at once, so a search errors within about a minute instead of hanging. An exhausted quota and other errors also fail at once. Errors name the status and OpenAI's
error code, never the key or the text.

### Embedding cache

- **Chose:** before a document's points are replaced, its existing points
  are read back with their vectors, and any new chunk whose `chunkHash`
  matches reuses that vector. Editing one paragraph re-embeds only its
  chunks.
- **Why:** speed and rate limits more than cost: re-embedding a
  50,000-token document costs well under a cent.
- **Rejected:** _a cache shared across documents:_ it would also cover moved
  files, but needs its own index and code for a saving that small.
