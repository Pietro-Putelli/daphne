import {
  checkTags,
  groupTagsByKey,
  maxTitleOrTagLength,
  type DataSource,
  type TagCheck,
} from "@/server/documents";
import type { ParsedId } from "../ids";
import { fitLines, joinLines, quotedTag, tagCountText } from "./format";
import { isInvalid, readText, readTextList, type Invalid } from "./input";

// Which documents a tool looks at: its `under` and `tags`. Nothing here knows
// which tags exist. The model learns that from `find_tags` and from tool
// results, and a tag it got wrong, or that covers only part of what it meant,
// is answered with the related ones.

const maxTags = 20;
/** Related tags one search may name, over all the tags it was given. */
const maxTagsInNote = 10;

export const tagsProperty = {
  type: "array",
  items: { type: "string" },
  description:
    "Only documents with these tags, written exactly as find_tags shows them, " +
    'without the quotes. Most tags have a kind before the ":", as in ' +
    '"kind:value"; the others are labels. A document needs one tag of each ' +
    "kind you give: two tags of one kind are alternatives, and labels count " +
    "as one kind.",
};

export type SearchScope = {
  dataSources: DataSource[];
  /** A path inside the one data source of `dataSources`. */
  under?: string;
  /** Never empty: an empty list means no tag filter. */
  tags?: string[];
};

/**
 * Reads `under` and `tags`. They narrow `dataSources`, the conversation's, and
 * never widen it. `parseUnder` says which ids the tool takes: `parseFolderId`,
 * or `parseId` when a document will do too.
 */
export function readScope(
  input: Record<string, unknown>,
  dataSources: DataSource[],
  parseUnder: (id: string, scope: DataSource[]) => ParsedId | Invalid,
): SearchScope | Invalid {
  const list = readTextList(input, "tags", {
    maxItems: maxTags,
    maxLength: maxTitleOrTagLength,
  });
  if (isInvalid(list)) return list;
  const tags = list?.length ? list : undefined;

  const under = readText(input, "under", { maxLength: 1_000 });
  if (isInvalid(under)) return under;
  if (under === undefined) return { dataSources, tags };

  const parsed = parseUnder(under, dataSources);
  if (isInvalid(parsed)) return parsed;

  return {
    dataSources: [parsed.dataSource],
    under: parsed.path === "" ? undefined : parsed.path,
    tags,
  };
}

/**
 * Gives the model hints for a better tag filter: which other tags exist with
 * the same key, or spelled alike (`checkTags` has the exact rule).
 *
 * Example: asked for Nimbus Health's closed tickets, the model filters on
 * `status:Closed` and finds none, because all three are `status:Resolved`. The
 * hint lists the other `status:` tags, so it can add Resolved and search again.
 *
 * The hint is one of two texts, or neither when there is nothing to add:
 * - `refusal`, when no document can match, as with `status:Done`, which doesn't
 *   exist. The caller returns it instead of searching.
 * - `note`, when documents can match, but other tags are related or one of
 *   several alternatives doesn't exist. The caller searches and puts it after
 *   the results.
 */
export async function getTagHints({
  tags,
  ...scope
}: SearchScope): Promise<{ refusal: string | null; note: string | null }> {
  if (tags === undefined) return { refusal: null, note: null };

  const checks = await checkTags({ ...scope, tags });
  const existing = new Set(
    checks.filter((check) => check.exists).map((check) => check.tag),
  );
  const canMatch = groupTagsByKey(tags).every((alternatives) =>
    alternatives.some((tag) => existing.has(tag)),
  );

  return canMatch
    ? { refusal: null, note: filterNote(checks) }
    : { refusal: filterRefusal(checks), note: null };
}

/**
 * "No matching chunks.", and why, when tags of several kinds were given: each
 * exists, so it looks as if there were none.
 */
export function nothingFound(
  what: "chunks" | "documents",
  tags: string[] = [],
): string {
  return groupTagsByKey(tags).length > 1
    ? `No matching ${what}. A document must have a tag of every kind you give.`
    : `No matching ${what}.`;
}

function filterRefusal(checks: TagCheck[]): string {
  const missing = checks.filter((check) => !check.exists);
  const existing = checks
    .filter((check) => check.exists)
    .map((check) => quotedTag(check.tag));

  const { text } = fitLines(missing.map(missingTagLine), (shown) => {
    const left = missing.length - shown;
    return joinLines(
      left > 0 ? `${left} more of your tags don't exist here either.` : null,
      existing.length > 0
        ? `Of your tags, these exist: ${shortList(existing)}.`
        : null,
      "Nothing was searched. Try again with the tags that fit, call find_tags, or search without tags.",
    );
  });
  return text;
}

function missingTagLine({ tag, related }: TagCheck): string {
  const start = `No document here has the tag ${quotedTag(tag)}`;
  if (related.total === 0) return `${start}, and none is spelled like it.`;

  const left = related.total - related.tags.length;
  const similar = related.tags.map(tagCountText).join(", ");
  return `${start}. Closest: ${similar}${left > 0 ? `, and ${left} more` : ""}.`;
}

function filterNote(checks: TagCheck[]): string | null {
  const missing = checks
    .filter((check) => !check.exists)
    .map((check) => quotedTag(check.tag));

  // The closest tag of each check first, so that no kind takes all the room.
  const closest = Array.from({ length: maxTagsInNote }, (_, rank) =>
    checks.flatMap((check) => check.related.tags[rank] ?? []),
  ).flat();
  const related = [...new Set(closest.map(tagCountText))];
  const hasMore = checks.some(
    (check) => check.related.total > check.related.tags.length,
  );

  const note = joinLines(
    missing.length > 0
      ? `[No document here has the tag ${shortList(missing)}.]`
      : null,
    related.length > 0
      ? `[Also in the documents, not in your filter: ${shortList(related, hasMore)}. Add those that mean what the user asked. The counts ignore your other tags.]`
      : null,
  );
  return note === "" ? null : note;
}

/** Joins the first texts, and says when some are left out, here or before. */
function shortList(texts: string[], hasMore = false): string {
  const list = texts.slice(0, maxTagsInNote).join(", ");
  return hasMore || texts.length > maxTagsInNote ? `${list}, and more` : list;
}
