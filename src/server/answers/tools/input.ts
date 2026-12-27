import {
  closedListProblem,
  priorityValues,
  statusValues,
} from "@/server/documents";

// Readers for tool input, which comes from the model and is untrusted. Each
// returns the value, undefined when the key is absent (or null), or
// `{ invalid }` with a reason the model can act on. Unknown keys are ignored:
// models sometimes add extra fields, and rejecting them only costs a step.

export type Invalid = { invalid: string };

export function isInvalid(value: unknown): value is Invalid {
  return (
    typeof value === "object" &&
    value !== null &&
    "invalid" in value &&
    typeof value.invalid === "string"
  );
}

export function readInputObject(
  input: unknown,
): Record<string, unknown> | Invalid {
  if (typeof input !== "object" || input === null || Array.isArray(input)) {
    return { invalid: "The input must be a JSON object." };
  }
  return Object.fromEntries(Object.entries(input));
}

export function readText(
  input: Record<string, unknown>,
  key: string,
  { minLength = 1, maxLength }: { minLength?: number; maxLength: number },
): string | undefined | Invalid {
  const value = input[key];
  if (value === undefined || value === null) {
    return undefined;
  }

  if (typeof value !== "string") return { invalid: `${key} must be text.` };
  if (value.trim().length < minLength || value.length > maxLength) {
    return {
      invalid: `${key} must be ${minLength} to ${maxLength} characters.`,
    };
  }
  return value;
}

export function readTextList(
  input: Record<string, unknown>,
  key: string,
  { maxItems, maxLength }: { maxItems: number; maxLength: number },
): string[] | undefined | Invalid {
  const value = input[key];
  if (value === undefined || value === null) {
    return undefined;
  }

  if (
    !Array.isArray(value) ||
    !value.every((item) => typeof item === "string")
  ) {
    return { invalid: `${key} must be a list of text.` };
  }
  if (value.length > maxItems) {
    return { invalid: `${key} holds at most ${maxItems} values.` };
  }
  if (value.some((item) => item.length === 0 || item.length > maxLength)) {
    return {
      invalid: `Each ${key} value must be 1 to ${maxLength} characters.`,
    };
  }
  return value;
}

export function readInteger(
  input: Record<string, unknown>,
  key: string,
  { min, max }: { min: number; max: number },
): number | undefined | Invalid {
  const value = input[key];
  if (value === undefined || value === null) {
    return undefined;
  }

  if (!Number.isInteger(value) || Number(value) < min || Number(value) > max) {
    return { invalid: `${key} must be a whole number from ${min} to ${max}.` };
  }
  return Number(value);
}

/**
 * The `tags` property of every tool that filters by tag. Its description is how
 * the model learns which tags exist:
 *
 * 1. Ingest saves each document's tags: `status:done`, `assignee:Liam Chen`.
 * 2. The user asks "Which closed tickets is Liam Chen assigned to?".
 * 3. The model gets the question and this description, and writes the tags
 *    itself: `["assignee:Liam Chen", "status:done", "status:canceled"]`.
 * 4. The tool finds the documents whose saved tags match, and the model answers
 *    from them. When none do, `impossibleTagsHint` says if a value was wrong.
 *
 * Steps 1 and 3 must use the same words, so both take the values from
 * `documents/tags.ts`.
 */
export const tagsProperty = {
  type: "array",
  items: { type: "string" },
  description:
    "Only documents with these tags. Items from apps such as GitHub and Jira " +
    `have tags with a key: "status:" with ${statusValues.join(", ")}; ` +
    `"priority:" with ${priorityValues.join(", ")}; "assignee:", "author:" ` +
    'and "customer:" with the full name as the documents write it, e.g. ' +
    '"assignee:Liam Chen". Any other tag is a label, e.g. "latency". A ' +
    "document needs one tag of each kind you give: " +
    '["priority:p1", "status:open", "status:blocked"] finds p1 items that ' +
    "are open or blocked. Labels count as one kind.",
};

/**
 * What to add to "nothing found" when a tag has a value no app item can have,
 * such as `status:closed`: without it, the model reads the empty result as
 * "there are none". Only said when nothing was found, because a document's
 * front matter can hold any tag, `status:draft` included.
 */
export function impossibleTagsHint(tags: string[]): string {
  const problems = tags.flatMap((tag) => closedListProblem(tag) ?? []);
  return [...new Set(problems)].map((problem) => ` ${problem}.`).join("");
}
