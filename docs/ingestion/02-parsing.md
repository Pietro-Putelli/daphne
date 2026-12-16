# Parsing: section trees

**Code:** `src/server/core/sections.ts`, `src/server/ingest/`.

Every format becomes the same structure, `{ prefix, content, sections }`. A
prefix is a heading: the splitter repeats it at the start of every chunk below
it. The splitter never needs to know the original format.

## A tree, not flat text

- **Chose:** keep the document's structure as a tree of headings and blocks.
- **Why:** a chunk about "step 3" means nothing without its path ("Runbook:
  Postgres failover › Promote the replica"). The tree also gives the splitter
  natural places to cut.
- **Rejected:**
  - _Flat text cut into windows:_ chunks lose their headings and are cut
    mid-section.
  - _One chunk per heading:_ sizes vary from a line to pages.
- **Cost:** one parser per format.

## `#` and `##` open sections; deeper headings stay in the text

- **Why:** every level becomes a prefix repeated in each chunk. Two levels
  plus the title cost at most three eighths of a chunk; deeper levels would
  crowd out the text. `###` sections are usually short and pack well with
  their neighbours.
- **Rejected:** _all six levels._
- **Revisit when:** long documents have large `###` sections that keep getting
  cut.

## Each block is its own leaf

Each paragraph, list, table or code block is a leaf, and so is each paragraph
of a plain-text file. The splitter packs whole blocks into chunks and cuts
inside one only when that block alone is too big.

## The title starts every chunk

- **Chose:** a `$title: …` line, and `$author: …` when known, heads every
  chunk. The title comes from front matter, else the first `#` heading, else
  the file name; a `#` heading equal to the title is not repeated.
- **Left out on purpose:** the update time. It would change every chunk's
  text whenever the file changes, forcing every chunk to be embedded again.

## Front matter: only title, tags and author

- **Why:** values with the wrong type are rejected with a reason rather than
  silently ignored, and nothing unvalidated reaches search payloads.
- **Revisit when:** a search filter needs another field.

## Plain text: no guessed headings

- **Rejected:** _guessing headings_ from all-caps lines or numbering. A false
  positive would put a random line at the top of every chunk below it.
- **Cost:** plain-text chunks carry only the title.

## Libraries

- **Chose:** the `mdast` family (`mdast-util-from-markdown`, GFM and front
  matter extensions). It gives a syntax tree and writes Markdown back from it.
- **Rejected:**
  - _Regular expressions for headings:_ break on `#` inside code blocks.
  - _`marked` or `markdown-it`:_ built to render HTML; we need the tree and
    Markdown back.

## Encoding

Files must be valid UTF-8; an invalid file is reported, not indexed with
replacement characters. Windows line endings are normalised.

## PDFs

Text is extracted by Apache Tika, a container that runs alongside the app.
Each page becomes a section headed `$pdfPage: n/N`, so citations can name the
page, and its paragraphs become leaves. Tika doesn't recover headings.

- **Rejected:** _a hosted OCR model returning Markdown:_ better headings and
  tables, but a cost per page and the content leaves our infrastructure.
