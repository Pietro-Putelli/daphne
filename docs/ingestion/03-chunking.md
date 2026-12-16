# Chunking

**Code:** `src/server/core/splitter.ts`, `src/server/core/tokens.ts`.

The splitter turns a section tree into chunks of at most 512 tokens, each
starting with its title and heading path:

1. Count the tokens of every heading and block.
2. A section that fits whole becomes one chunk.
3. Otherwise its children are packed, in order, into as few chunks as fit.
4. A single block too big for a chunk is cut into equal pieces, at sentence
   ends or line breaks when one is close.
5. Chunks that are only whitespace are dropped.

Each chunk is `{ chunkOffset, text, chunkHash, tokenCount }`.

## Structure-aware packing

- **Rejected:**
  - _Fixed-size windows with overlap:_ cut mid-sentence, store the overlap
    twice (more vectors, duplicate hits), and lose the headings.
  - _Recursive character splitters:_ count characters instead of tokens and
    don't carry headings into each chunk.
- **Cost:** more code than a window splitter.

## 512 tokens

- **Why:** small enough that a vector stays about one topic, big enough for a
  full procedure step with its headings; several hits still fit in an answer
  prompt.
- **Rejected:**
  - _256:_ more chunks, and headings take a larger share of each.
  - _1024 or more:_ one vector averages several topics, so precision drops.
- **Revisit when:** search evaluation shows chunks missing context.

## A constant in code, not a setting

- **Why:** two machines with different values would mix chunk sizes in one
  data source without anyone noticing. A change goes through review, followed
  by re-chunking.
- **Rejected:** _an environment variable._
- `bun run chunks --max-chunk-size N` still overrides it for experiments.

## Tokens counted with the model's own tokenizer

- **Chose:** `cl100k_base`, the tokenizer of `text-embedding-3-large`, through
  `js-tiktoken`. It is plain JavaScript, with no native build.
- **Rejected:** _estimating from characters (≈4 per token):_ wrong for code
  and for languages other than English.

## Equal pieces, cut at sentence ends

- **Chose:** an oversized block is cut into pieces of equal size, not
  512 + 512 + a small stub. Each cut then moves back to the nearest sentence
  end or line break, at most a quarter of the piece back; a cut never moves
  past the limit. The cut goes after a line break, so the next piece starts a
  line, and a list number such as `2.` is not a sentence end. When no
  sentence end is close (a table, a long URL), the cut stays at the token. A
  cut never splits a character.
- **Rejected:**
  - _Cutting at exactly 512:_ a tiny last piece, and cuts mid-sentence.
  - _A sentence-splitting library:_ language rules and another dependency.
- **Cost:** some pieces are a little shorter, so slightly more chunks.

## Token counts are summed, not re-counted

- **Chose:** each heading and block is counted once, and a chunk's count is
  the sum of its parts.
- **Accepted trade-off:** tokens can merge where two parts meet, so encoding
  the finished chunk may differ by a token or so. The embedding model accepts
  8,191 tokens; re-counting every chunk would buy nothing. On the sample
  documents, re-counting gives exactly the summed numbers.

## Headings capped at 64 tokens each

- **Chose:** a heading longer than an eighth of a chunk is cut, ends in `...`,
  and the rest moves into the text. Title, `#` and `##` then take at most 192
  tokens. A heading over the cap only by its line break is kept whole.
- **Safety check:** a document whose headings take half a chunk or more is
  rejected (`headings-too-long`). Only a tree deeper than title, `#` and `##`
  could reach it.

## `chunkHash`: SHA-256 of the text, from `node:crypto`

- **Why:** ingest reuses the vector of any chunk whose text hasn't changed
  (the [embedding cache](04-vectors.md)), so the hash covers the text only: a
  tag change keeps every vector.
- **Rejected:**
  - _BLAKE3:_ faster, but needs a package; hashing time is nothing next to an
    embedding call.
  - _Bun's own hasher:_ ties the code to Bun; `node:crypto` runs anywhere.

## How to check

- `bun test tests/server/core`: packing, heading paths, sentence cuts,
  characters kept whole, the heading cap and `headings-too-long`.
- `bun run chunks dev/sample-docs`: every chunk is at most 512 tokens and
  starts with its `$title:` line.
- `bun run chunks dev/sample-docs --max-chunk-size 64`: packing, equal cuts
  and heading paths at a small scale.
