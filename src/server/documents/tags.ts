// The tags with a meaning of their own: `<key>:<value>`, with a fixed set of
// keys. Whoever writes a tag and whoever filters by it must agree on these
// lists, so ingest checks tags against them and the search tools show them to
// the model. Any other tag is a label: free text, e.g. `latency`.

export const tagKeys = [
  "status",
  "priority",
  "assignee",
  "author",
  "customer",
] as const;

/**
 * The same words for every app: Jira's Resolved and GitHub's merged are both
 * `done`, so one filter finds both.
 */
export const statusValues = [
  "triage",
  "open",
  "in_progress",
  "in_review",
  "blocked",
  "done",
  "canceled",
] as const;

export const priorityValues = ["p0", "p1", "p2", "p3", "p4"] as const;

/** The keys whose values are a closed list. The other keys hold names. */
const closedLists = new Map<string, readonly string[]>([
  ["status", statusValues],
  ["priority", priorityValues],
]);

/**
 * Says which values exist when `tag` has one that can't:
 * `status:closed` → "status must be one of triage, open, …". Null for every
 * other tag, labels included. Never repeats the tag's own value, which is
 * source text and must not reach logs.
 */
export function closedListProblem(tag: string): string | null {
  const [key] = tag.split(":", 1);
  const values = closedLists.get(key);
  if (!values || values.some((value) => tag === `${key}:${value}`)) return null;

  return `${key} must be one of ${values.join(", ")}`;
}

/**
 * Groups tags for a filter that wants any tag of each group: one group per
 * key, and one for all labels. A tag with an unknown key, which only a
 * document's front matter can hold, is a label. No tags give no group, so a
 * caller for whom an empty list allows nothing must check for it first.
 */
export function groupTagsByKey(tags: string[]): string[][] {
  const groups = new Map<string | null, string[]>();
  for (const tag of tags) {
    const key = tagKeys.find((known) => tag.startsWith(`${known}:`)) ?? null;
    groups.set(key, [...(groups.get(key) ?? []), tag]);
  }

  return [...groups.values()];
}
