import { KNOBS } from "@/server/knobs";
import { formatId } from "../ids";
import { findSource } from "../sources";
import { documentOpenTag, sliceEnd } from "./format";
import {
  isInvalid,
  readInputObject,
  readInteger,
  readText,
  type Invalid,
} from "./input";
import type { AnswerTool, ToolContext, ToolResult } from "./types";

// Gives back text that a clear or a summary removed. It returns as little as
// the model needs, because whatever it returns fills the room just made.

const maxRefCharacters = 10;
const maxFindCharacters = 200;

/** How much text `find` shows around a match: a few sentences to quote from. */
const excerptCharacters = 1_000;

/** Keeps a `find` result well under `KNOBS.maxToolOutputCharacters`. */
const maxExcerpts = 5;

export const openRefTool: AnswerTool = {
  definition: {
    name: "open_ref",
    description:
      "Get back text of a ref from earlier in this conversation, exactly as " +
      "it was shown, after its result was removed. With find, returns only " +
      "the text around the words you give: use it to quote. Without find, " +
      "returns the passage, a slice at a time when it is long. The document " +
      "block keeps the same ref.",
    inputSchema: {
      type: "object",
      properties: {
        ref: {
          type: "string",
          description: 'The ref to reopen, e.g. "k3x".',
        },
        find: {
          type: "string",
          description:
            'Literal words to find in the passage, ignoring case, e.g. "gravest objection". Not a regex.',
        },
        offset: {
          type: "integer",
          description:
            "Without find: where to start reading, in characters of this passage, not of the document (default 0). Each slice's footer gives the next one.",
        },
      },
      required: ["ref"],
    },
  },
  run: openRef,
};

/**
 * Reads the text saved when the ref was first shown, never the document as it
 * is now: an answer that cites the ref points to that saved text.
 */
async function openRef(
  input: unknown,
  context: ToolContext,
): Promise<ToolResult> {
  const parsed = parseOpenInput(input);
  if (isInvalid(parsed)) return { ok: false, output: parsed.invalid };

  const { ref, find, offset } = parsed;
  const notFound = {
    ok: false,
    output: `No ref "${ref}" in this conversation.`,
  };
  if (context.conversationId === null) return notFound;

  const source = await findSource({
    conversationId: context.conversationId,
    messageId: context.messageId,
    ref,
  });
  const dataSource = context.dataSources.find(
    ({ id }) => id === source?.dataSourceId,
  );
  if (!source || !dataSource) return notFound;

  const id = formatId(dataSource, source.documentId);
  const openTag = documentOpenTag({
    ref,
    id,
    title: source.title,
    sourceUpdatedAt: source.sourceUpdatedAt,
    tags: source.tags,
  });

  // Neither returns `sources`: the ref keeps the one it has.
  return find === undefined
    ? readPassage({ openTag, text: source.text, offset })
    : findInPassage({ ref, id, openTag, text: source.text, find });
}

/**
 * The passage whole when it fits in the cap, as it was first shown. Only a
 * search result can be longer: it is read in slices with `offset`.
 */
function readPassage({
  openTag,
  text,
  offset,
}: {
  openTag: string;
  text: string;
  offset: number;
}): ToolResult {
  const whole = passageBlock(openTag, text);
  if (offset === 0 && whole.length <= KNOBS.maxToolOutputCharacters) {
    return { ok: true, output: whole };
  }

  const length = text.length;
  const continueFooter = (start: number, end: number) =>
    `[Characters ${start}–${end} of ${length} in this passage. Continue with offset ${end}, or use find.]`;
  const room =
    KNOBS.maxToolOutputCharacters -
    `${passageBlock(openTag, "")}\n${continueFooter(length, length)}`.length;

  const end = sliceEnd(text, { offset, room });
  const block = passageBlock(openTag, text.slice(offset, end));
  const footer =
    end < length
      ? continueFooter(offset, end)
      : `[End of passage: ${length} characters.]`;

  return { ok: true, output: `${block}\n${footer}` };
}

/**
 * The text around each match, in passage order. A match the last excerpt
 * already shows gets none of its own.
 *
 * It gives no line numbers or offsets, unlike `read_document`'s grep: they
 * would count from the start of the passage, and `read_document` would read
 * them as counting from the start of the document.
 */
function findInPassage({
  ref,
  id,
  openTag,
  text,
  find,
}: {
  ref: string;
  id: string;
  openTag: string;
  text: string;
  find: string;
}): ToolResult {
  const searchedText = foldForSearch(text);
  const words = foldForSearch(find.trim());
  const charactersBefore = Math.floor((excerptCharacters - words.length) / 2);

  const excerpts: string[] = [];
  let shownThrough = 0;
  let matchCount = 0;
  let hiddenCount = 0;

  let position = searchedText.indexOf(words);

  while (position >= 0) {
    const matchEnd = position + words.length;
    matchCount += 1;

    if (matchEnd > shownThrough && excerpts.length < maxExcerpts) {
      const start = Math.max(0, position - charactersBefore);
      const end = start + excerptCharacters;
      excerpts.push(
        `${start > 0 ? "…" : ""}${text.slice(start, end)}${end < text.length ? "…" : ""}`,
      );
      shownThrough = end;
    } else if (matchEnd > shownThrough) {
      hiddenCount += 1;
    }

    position = searchedText.indexOf(words, matchEnd);
  }

  if (matchCount === 0) {
    return {
      ok: true,
      output: `[Nothing in ${ref} contains "${find}". Try other words it may use, or open_ref without find to read it. To search by meaning, call semantic_search with under "${id}".]`,
    };
  }

  const block = passageBlock(openTag, excerpts.join("\n\n[…]\n\n"));
  const footer =
    hiddenCount === 0
      ? `[Matches: ${matchCount}.]`
      : `[Matches: ${matchCount}, ${hiddenCount} of them not shown. Use more specific words.]`;

  return { ok: true, output: `${block}\n${footer}` };
}

/**
 * Drops what the model can't be expected to type as the document has it: case,
 * curly quotes, and a line break between two words. One character stands for
 * one, so a position in the result is the same position in `text`. (A rare
 * letter such as "İ" grows in lower case, which only moves an excerpt a
 * little.)
 */
function foldForSearch(text: string): string {
  return text
    .replace(/[‘’]/g, "'")
    .replace(/[“”]/g, '"')
    .replace(/\s/g, " ")
    .toLowerCase();
}

/**
 * As in the tools that first showed it: a text ending at a line break already
 * ends with its "\n".
 */
function passageBlock(openTag: string, text: string): string {
  const close = text.endsWith("\n") ? "</document>" : "\n</document>";
  return `${openTag}\n${text}${close}`;
}

/** With `find`, `offset` is not used: the whole passage is searched. */
type OpenInput = { ref: string; find?: string; offset: number };

function parseOpenInput(input: unknown): OpenInput | Invalid {
  const object = readInputObject(input);
  if (isInvalid(object)) {
    return object;
  }

  const ref = readText(object, "ref", { maxLength: maxRefCharacters });
  if (isInvalid(ref)) {
    return ref;
  }
  if (ref === undefined) return { invalid: "ref is required." };

  const find = readText(object, "find", { maxLength: maxFindCharacters });
  if (isInvalid(find)) {
    return find;
  }

  const offset = readInteger(object, "offset", {
    min: 0,
    max: Number.MAX_SAFE_INTEGER,
  });
  if (isInvalid(offset)) {
    return offset;
  }

  return { ref, find, offset: offset ?? 0 };
}
