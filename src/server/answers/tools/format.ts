import type { DataSource, DocumentRevision } from "@/server/documents";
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
 * `<document ref="k3x" id="ops/runbooks/failover.md" title="Database
 * failover" updated="2026-03-04" tags="incident, db">`: opens a block of
 * document text in `semantic_search` and `read_document`. `ref` is what an
 * answer cites the block's text by.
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
    `id="${escapeAttribute(id)}"`,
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
    revision.title.replace(/\s+/g, " ").trim(),
    `updated ${formatDay(revision.sourceUpdatedAt)}`,
  ];
  if (revision.tags.length > 0) {
    fields.push(`tags: ${revision.tags.join(", ")}`);
  }
  return fields.join(" | ");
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
