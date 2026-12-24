import { findLatestRevision, loadDocumentText } from "@/server/documents";
import { KNOBS } from "@/server/knobs";
import { refsExhausted } from "../citations";
import { formatId, parseId, type ParsedId } from "../ids";
import { documentOpenTag, fitLines } from "./format";
import {
  isInvalid,
  readInputObject,
  readInteger,
  readText,
  type Invalid,
} from "./input";
import type { AnswerTool, ToolContext, ToolResult, ToolSource } from "./types";

// Reads a document's latest revision from its processed copy: the text its
// chunks were cut from. Every result, footer included, fits in
// `KNOBS.maxToolOutputCharacters`; a longer document is read in slices with
// `offset`.

const maxGrepCharacters = 200;

/** A matching line longer than this is cut around its first match. */
const maxMatchLineCharacters = 300;

export const readDocumentTool: AnswerTool = {
  definition: {
    name: "read_document",
    description:
      "Read a document's text, a slice at a time, or find the lines that " +
      "contain a word with grep. Each grep match gives its line's offset: " +
      "pass it as offset to read from that line.",
    inputSchema: {
      type: "object",
      properties: {
        id: {
          type: "string",
          description: 'The document id, e.g. "handbook/travel/expenses.md".',
        },
        offset: {
          type: "integer",
          description:
            "Where to start reading, in characters (default 0). Each slice's footer gives the next one.",
        },
        grep: {
          type: "string",
          description:
            "Literal text to find, ignoring case, in the whole document. Not a regex. Cannot be combined with offset.",
        },
      },
      required: ["id"],
    },
  },
  run: readDocument,
};

type ReadInput = ParsedId & { offset: number; grep?: string };

async function readDocument(
  input: unknown,
  context: ToolContext,
): Promise<ToolResult> {
  const parsed = parseReadInput(input, context);
  if (isInvalid(parsed)) return { ok: false, output: parsed.invalid };
  const ref = context.refs.at(0);
  if (ref === undefined) return { ok: false, output: refsExhausted };

  const id = formatId(parsed.dataSource, parsed.path);
  const revision = await findLatestRevision({
    dataSourceId: parsed.dataSource.id,
    documentId: parsed.path,
  });
  if (!revision) {
    return {
      ok: false,
      output: `No document ${id}; it may have been deleted.`,
    };
  }

  const text = await loadDocumentText({
    dataSource: parsed.dataSource,
    documentId: parsed.path,
    contentHash: revision.contentHash,
  });
  if (!text) {
    console.error(
      `read_document: no processed copy of ${id} (revision ${revision.id}); run \`bun run rechunk\`.`,
    );
    return { ok: false, output: `The text of ${id} is not available.` };
  }

  const openTag = documentOpenTag({
    ref,
    id,
    title: revision.title,
    sourceUpdatedAt: revision.sourceUpdatedAt,
    tags: revision.tags,
  });
  // What the block's ref points to; each reader adds the text it showed.
  const source = {
    ref,
    dataSourceId: parsed.dataSource.id,
    documentId: parsed.path,
    revisionId: revision.id,
    title: revision.title,
  };
  return parsed.grep === undefined
    ? readSlice({
        id,
        openTag,
        source,
        fullText: text.fullText,
        offset: parsed.offset,
      })
    : grepLines({
        openTag,
        source,
        fullText: text.fullText,
        grep: parsed.grep,
      });
}

type SourceWithoutText = Omit<ToolSource, "text">;

/**
 * One slice from `offset`, as long as the cap allows. It ends after a line
 * break when one falls in the slice's last fifth, so a slice rarely stops
 * mid-word, and never inside a surrogate pair. The footer names the exact
 * offset to continue from.
 */
function readSlice({
  id,
  openTag,
  source,
  fullText,
  offset,
}: {
  id: string;
  openTag: string;
  source: SourceWithoutText;
  fullText: string;
  offset: number;
}): ToolResult {
  const length = fullText.length;
  if (offset > 0 && offset >= length) {
    return {
      ok: false,
      output: `offset ${offset} is past the end of ${id} (${length} characters).`,
    };
  }

  // Room for the slice once the tag and the longest possible footer fit.
  const longestFooter = `[Characters ${length}–${length} of ${length}. Continue with offset ${length}.]`;
  const room =
    KNOBS.maxToolOutputCharacters -
    `${openTag}\n\n</document>\n${longestFooter}`.length;

  let end = Math.min(length, offset + room);
  if (end < length) {
    const lineEnd = fullText.lastIndexOf("\n", end - 1) + 1;
    if (lineEnd > offset + room * 0.8) end = lineEnd;
    else if (isHighSurrogate(fullText.charCodeAt(end - 1))) end -= 1;
  }

  const footer = sliceFooter({ start: offset, end, length });
  const slice = fullText.slice(offset, end);
  // A slice ending at a line break already ends with its "\n".
  const close = slice.endsWith("\n") ? "</document>" : "\n</document>";
  return {
    ok: true,
    output: `${openTag}\n${slice}${close}\n${footer}`,
    sources: [{ ...source, text: slice }],
  };
}

function sliceFooter({
  start,
  end,
  length,
}: {
  start: number;
  end: number;
  length: number;
}): string {
  return end < length
    ? `[Characters ${start}–${end} of ${length}. Continue with offset ${end}.]`
    : `[End of document: ${length} characters.]`;
}

function isHighSurrogate(code: number): boolean {
  return code >= 0xd800 && code <= 0xdbff;
}

/**
 * Every line containing `grep`, as `L50 (offset 1519): …`. The offset is
 * where the line starts in the document: passed back as `offset`, it reads
 * from that line, so one call reaches a match instead of paging to it.
 *
 * The match is literal and ignores case: a regex written by the model could
 * hang the process. It runs over the whole document, never from an offset.
 */
function grepLines({
  openTag,
  source,
  fullText,
  grep,
}: {
  openTag: string;
  source: SourceWithoutText;
  fullText: string;
  grep: string;
}): ToolResult {
  const needle = grep.toLowerCase();
  const matches = [];
  let lineStart = 0;
  for (const [index, line] of fullText.split("\n").entries()) {
    const position = line.toLowerCase().indexOf(needle);
    if (position >= 0) {
      matches.push(
        `L${index + 1} (offset ${lineStart}): ${matchExcerpt(line, position)}`,
      );
    }
    lineStart += line.length + 1;
  }

  if (matches.length === 0) {
    return { ok: true, output: `[No line contains "${grep}".]` };
  }

  // The tag counts as one line; the closing tag goes with the footer.
  const { text, shown } = fitLines([openTag, ...matches], (shown) => {
    const shownMatches = Math.max(0, shown - 1);
    const note =
      shownMatches < matches.length
        ? `[Showing ${shownMatches} of ${matches.length} matching lines; use a more specific grep.]`
        : `[${matches.length} matching ${matches.length === 1 ? "line" : "lines"}.]`;
    return `</document>\n${note}`;
  });
  // The source is the matching lines shown; without the tag, no ref shows.
  const shownMatches = matches.slice(0, Math.max(0, shown - 1));
  return {
    ok: true,
    output: text,
    sources:
      shown > 0 ? [{ ...source, text: shownMatches.join("\n") }] : undefined,
  };
}

/**
 * The line without a trailing "\r", or, when it is too long (minified text,
 * a PDF page with no line breaks), the part around the match.
 */
function matchExcerpt(line: string, position: number): string {
  const text = line.endsWith("\r") ? line.slice(0, -1) : line;
  if (text.length <= maxMatchLineCharacters) return text;

  const start = Math.max(0, position - maxMatchLineCharacters / 3);
  const end = Math.min(text.length, start + maxMatchLineCharacters);
  return `${start > 0 ? "…" : ""}${text.slice(start, end)}${end < text.length ? "…" : ""}`;
}

/** The id must name a document. `grep` and `offset` exclude each other. */
function parseReadInput(
  input: unknown,
  context: ToolContext,
): ReadInput | Invalid {
  const object = readInputObject(input);
  if (isInvalid(object)) return object;

  const id = readText(object, "id", { maxLength: 1_000 });
  if (isInvalid(id)) return id;
  if (id === undefined) return { invalid: "id is required." };

  const parsed = parseId(id, context.dataSources);
  if ("invalid" in parsed) return parsed;
  if (parsed.path === "" || parsed.path.endsWith("/")) {
    return {
      invalid: `"${id}" is a folder id: use list_folder, or read one of its documents.`,
    };
  }

  const offset = readInteger(object, "offset", {
    min: 0,
    max: Number.MAX_SAFE_INTEGER,
  });
  if (isInvalid(offset)) return offset;

  const grep = readText(object, "grep", { maxLength: maxGrepCharacters });
  if (isInvalid(grep)) return grep;

  // Silently ignoring one would let the model believe grep ran from offset.
  if (grep !== undefined && offset !== undefined) {
    return {
      invalid:
        "Use offset or grep, not both: grep always searches the whole document, and each match gives the offset to read from.",
    };
  }

  return { ...parsed, offset: offset ?? 0, grep };
}
