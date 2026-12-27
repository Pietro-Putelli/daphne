// A tag is any text a source brings. One with a `:`, such as `status:Resolved`
// or `Contract tier:Gold`, has a key: the text before the first `:`. Any other
// tag is a label, e.g. `latency`.
//
// There is no list of keys or values on purpose: every customer has fields of
// their own, and a list here would refuse them. The answer tools look up which
// ones exist instead (`findTags` and `checkTags` in browse.ts, which repeats
// the rule of `tagKey` in SQL). The API and `bun run search` don't: there, a
// tag that doesn't exist finds nothing.

/**
 * `status:In Progress` → `status`, in lower case, so that `Status` is the same
 * key. Null for a label: a tag without a `:`, or with nothing before it.
 */
export function tagKey(tag: string): string | null {
  const colon = tag.indexOf(":");
  if (colon === -1) return null;

  return tag.slice(0, colon).trim().toLowerCase() || null;
}

/**
 * Groups tags for a filter that wants any tag of each group: one group per
 * key, and one for all labels. No tags give no group, so a caller for whom an
 * empty list allows nothing must check for it first.
 */
export function groupTagsByKey(tags: string[]): string[][] {
  const groups = new Map<string | null, string[]>();
  for (const tag of tags) {
    const key = tagKey(tag);
    groups.set(key, [...(groups.get(key) ?? []), tag]);
  }

  return [...groups.values()];
}
