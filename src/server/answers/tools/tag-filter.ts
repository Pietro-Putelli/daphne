import {
  checkTags,
  groupTagsByKey,
  maxTitleOrTagLength,
  type DataSource,
} from "@/server/documents";
import type { ParsedId } from "../ids";
import { joinLines, quotedTag, tagCountText } from "./format";
import { isInvalid, readText, readTextList, type Invalid } from "./input";

// Which documents a tool looks at: its `under` and `tags`. Nothing here knows
// which tags exist. The model learns that from `find_tags` and from tool
// results, and a tag it got wrong, or that covers only part of what it meant,
// is answered with the related ones.

const maxTags = 20;
/** Related tags one search may name, over all the tags it was given. */
const maxTagsInHints = 10;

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
 * Gives the model hints for a better tag filter: which of its tags don't exist,
 * and which others have the same key, or are spelled alike (`checkTags` has the
 * exact rule). Null when there is nothing to say.
 *
 * Example: asked for Nimbus Health's closed tickets, the model filters on
 * `status:Closed` and finds none, because all three are `status:Resolved`. The
 * hints list the other `status:` tags, so it can add Resolved and search again.
 *
 * The caller searches either way, and puts the hints last in its output: an
 * empty result reads as "there are none", and any other as "these are all".
 */
export async function getTagHints({
  tags,
  ...scope
}: SearchScope): Promise<string | null> {
  if (tags === undefined) return null;

  const checks = await checkTags({ ...scope, tags });
  const missing = checks
    .filter((check) => !check.exists)
    .map((check) => quotedTag(check.tag));

  // The closest tag of each check first, so that no kind takes all the room.
  const closest = Array.from({ length: maxTagsInHints }, (_, rank) =>
    checks.flatMap((check) => check.related.tags[rank] ?? []),
  ).flat();
  const related = [...new Set(closest.map(tagCountText))];
  const hasMore = checks.some(
    (check) => check.related.total > check.related.tags.length,
  );

  const hints = joinLines(
    missing.length > 0
      ? `[No document here has the tag ${shortList(missing)}. Call find_tags, or search without tags.]`
      : null,
    related.length > 0
      ? `[Also in the documents, not in your filter: ${shortList(related, hasMore)}. Add those that mean what the user asked. The counts ignore your other tags.]`
      : null,
  );
  return hints === "" ? null : hints;
}

/**
 * "No matching chunks.", and why, when tags of several kinds were given: each
 * may exist, only not on the same document.
 */
export function nothingFound(
  what: "chunks" | "documents",
  tags: string[] = [],
): string {
  return groupTagsByKey(tags).length > 1
    ? `No matching ${what}. A document must have a tag of every kind you give.`
    : `No matching ${what}.`;
}

/** Joins the first texts, and says when some are left out, here or before. */
function shortList(texts: string[], hasMore = false): string {
  const list = texts.slice(0, maxTagsInHints).join(", ");
  return hasMore || texts.length > maxTagsInHints ? `${list}, and more` : list;
}
