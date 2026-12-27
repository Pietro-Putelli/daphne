import type {
  DataSource,
  DocumentRevision,
  TagCount,
} from "@/server/documents";
import { KNOBS } from "@/server/knobs";
import { formatId } from "../ids";

// Output formats shared by the tools. What they print is what the model reads,
// and replay sends it back on every later request, until old results are
// cleared. `clearedNote` then keeps what follows the last `</document>`, so a
// footer that says how to continue must come after it.

/** `2026-03-04`: the day, in UTC. */
export function formatDay(date: Date): string {
  return date.toISOString().slice(0, 10);
}

/** Makes `value` safe inside a double-quoted attribute. */
export function escapeAttribute(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll('"', "&quot;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replace(/\s+/g, " ");
}

/**
 * Keeps `text` inside the blocks that hold it: where it would open or close
 * one of `tags`, its "<" becomes "‹". Without it, a document could end its own
 * block and continue as a note from the application, or start a block with a
 * ref of its choice. One character stands for one, so lengths and offsets hold.
 */
export function escapeTags(text: string, tags: string[]): string {
  const tagStart = new RegExp(
    `<(?=\\s*(?:/\\s*)?(?:${tags.join("|")})\\b)`,
    "gi",
  );
  return text.replace(tagStart, "‹");
}

/**
 * Document text, ready to go in a `<document>` block. A tool saves it like
 * this in its `sources` too: they hold what the model saw.
 */
export function escapeDocumentText(text: string): string {
  return escapeTags(text, ["document"]);
}

/**
 * `<document ref="k3x" id="ops/runbooks/failover.md" title="Database
 * failover" updated="2026-03-04" tags="incident, db">`: opens a block of
 * document text in `semantic_search` and `read_document`. `ref` is what an
 * answer cites the block's text by. `id` shows as it is, so that it opens the
 * document when sent back; `isValidDocumentId` keeps it safe here.
 */
export function documentOpenTag({
  ref,
  id,
  title,
  sourceUpdatedAt,
  tags,
}: {
  ref: string;
  id: string;
  title: string;
  sourceUpdatedAt: Date;
  tags: string[];
}): string {
  const attributes = [
    `ref="${ref}"`,
    `id="${id}"`,
    `title="${escapeAttribute(title)}"`,
    `updated="${formatDay(sourceUpdatedAt)}"`,
  ];
  if (tags.length > 0) {
    attributes.push(`tags="${escapeAttribute(tags.join(", "))}"`);
  }
  return `<document ${attributes.join(" ")}>`;
}

/**
 * `ops/runbooks/failover.md | Database failover | updated 2026-03-04 | tags:
 * incident, db`, on one line. No ref: a title is not evidence.
 */
export function documentLine(
  dataSource: DataSource,
  revision: DocumentRevision,
): string {
  const fields = [
    formatId(dataSource, revision.documentId),
    escapeDocumentText(revision.title.replace(/\s+/g, " ").trim()),
    `updated ${formatDay(revision.sourceUpdatedAt)}`,
  ];
  if (revision.tags.length > 0) {
    const tags = revision.tags.join(", ").replace(/\s+/g, " ");
    fields.push(`tags: ${escapeDocumentText(tags)}`);
  }
  return fields.join(" | ");
}

/**
 * `"customer:Nimbus Health"`: a tag, or its kind, in a text of the
 * application. As a JSON string it can't end its quotes, so whatever a document
 * uses as a tag, it can't pass for the application's own words.
 */
export function quotedTag(tag: string): string {
  return JSON.stringify(escapeDocumentText(tag.replace(/\s+/g, " ")));
}

/** `"customer:Nimbus Health" (7)`. */
export function tagCountText({ tag, documents }: TagCount): string {
  return `${quotedTag(tag)} (${documents})`;
}

/** Puts each text on a line of its own, leaving out the nulls. */
export function joinLines(...texts: (string | null)[]): string {
  return texts.filter((text) => text !== null).join("\n");
}

/**
 * Joins `lines` under `KNOBS.maxToolOutputCharacters`: keeps as many leading lines as fit with
 * `footer(shown)` after them, and returns how many it kept. The footer may
 * depend on that count (e.g. where to continue), so it is built last.
 */
export function fitLines(
  lines: string[],
  footer: (shown: number) => string | null,
): { text: string; shown: number } {
  for (let shown = lines.length; shown >= 0; shown--) {
    const end = footer(shown);
    const text = [...lines.slice(0, shown), ...(end ? [end] : [])].join("\n");
    if (text.length <= KNOBS.maxToolOutputCharacters) return { text, shown };
  }
  throw new Error("The footer alone is over the output cap.");
}

/**
 * Where a slice of `text` that starts at `offset` ends, at most `room`
 * characters later: after a line break when one falls in the slice's last
 * fifth, so a slice rarely stops mid-word, and never inside a surrogate pair.
 */
export function sliceEnd(
  text: string,
  { offset, room }: { offset: number; room: number },
): number {
  const end = offset + room;
  if (end >= text.length) return text.length;

  const lineEnd = text.lastIndexOf("\n", end - 1) + 1;
  if (lineEnd > offset + room * 0.8) return lineEnd;

  return characterBoundary(text, end);
}

/** `index`, or one less when a cut there would split a surrogate pair. */
export function characterBoundary(text: string, index: number): number {
  const codeBefore = text.charCodeAt(index - 1);
  const isHighSurrogate = codeBefore >= 0xd800 && codeBefore <= 0xdbff;
  return isHighSurrogate ? index - 1 : index;
}
