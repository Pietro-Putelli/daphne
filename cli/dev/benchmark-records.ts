// Turns the mock data of EnterpriseRAG-Bench into records, the format ingest
// reads (src/server/ingest/record.ts). It only maps fields: no files and no
// network, which are seed-benchmark.ts's. Everything Daphne knows about this
// data is here.
import type { AppRecord } from "@/server/ingest";

export const benchmarkApps = ["slack", "github", "jira", "confluence"] as const;

export type BenchmarkApp = (typeof benchmarkApps)[number];

/** One file of the benchmark. `path` is below `generated_data/sources/`. */
export type BenchmarkItem = { path: string; json: Record<string, unknown> };

export type ConvertedItem =
  /** `key` is below `sources/`: `jira/internal-support/dsid_….record.json`. */
  | { kind: "record"; key: string; record: AppRecord }
  /** A field every item of the app needs is missing. */
  | { kind: "incomplete"; field: string }
  /** A value the rules below don't know. Guessing would hide it for good. */
  | { kind: "unmapped"; field: string; value: string };

type Mapping = {
  requiredFields: string[];
  dateFields: string[];
  /** For the fields with a closed list in Daphne: the app's words for them. */
  values: Record<string, Record<string, string>>;
  convert: (item: BenchmarkItem) => { folder: string; record: AppRecord };
};

const mappings: Record<BenchmarkApp, Mapping> = {
  slack: {
    requiredFields: ["channel"],
    dateFields: [],
    values: {},
    convert: slackThread,
  },
  github: {
    requiredFields: ["repo", "pr_number", "title", "state", "created_at"],
    dateFields: ["created_at", "updated_at", "merged_at"],
    values: {
      state: { open: "in_review", merged: "done", closed: "canceled" },
    },
    convert: pullRequest,
  },
  jira: {
    requiredFields: [
      "project",
      "key",
      "summary",
      "status",
      "priority",
      "created_at",
    ],
    dateFields: ["created_at", "updated_at"],
    values: {
      status: {
        Triage: "triage",
        New: "open",
        "In Progress": "in_progress",
        Blocked: "blocked",
        "Waiting on Customer": "blocked",
        "Waiting on Approval": "blocked",
        "Waiting on Approver": "blocked",
        "Waiting on Security": "blocked",
        Resolved: "done",
        Closed: "done",
      },
      priority: { P0: "p0", P1: "p1", P2: "p2", P3: "p3", P4: "p4" },
    },
    convert: ticket,
  },
  confluence: {
    requiredFields: ["space", "title", "created_at"],
    dateFields: ["created_at", "last_updated"],
    values: {},
    convert: page,
  },
};

/** `2026-03-12` or `2026-03-12T11:03:00Z`. */
const knownDate = /^\d{4}-\d\d-\d\d(T\d\d:\d\d:\d\dZ)?$/;

export function toRecord(item: BenchmarkItem): ConvertedItem {
  const app = appOf(item.path);
  const { requiredFields, dateFields, values, convert } = mappings[app];
  const { json } = item;

  const missing = [...requiredFields, "dataset_doc_uuid"].find(
    (field) => textOf(json, field) === "",
  );
  if (missing) return { kind: "incomplete", field: missing };

  for (const [field, known] of Object.entries(values)) {
    const value = textOf(json, field);
    if (!Object.hasOwn(known, value)) return { kind: "unmapped", field, value };
  }
  for (const field of dateFields) {
    const value = textOf(json, field);
    if (value !== "" && !knownDate.test(value)) {
      return { kind: "unmapped", field, value };
    }
  }

  const { folder, record } = convert(item);
  return {
    kind: "record",
    // The benchmark names the documents of an answer by this id.
    key: `${app}/${folder}/${textOf(json, "dataset_doc_uuid")}.record.json`,
    record,
  };
}

export function appOf(path: string): BenchmarkApp {
  const app = benchmarkApps.find((name) => path.startsWith(`${name}/`));
  if (!app) throw new Error(`${path} is not from ${benchmarkApps.join(", ")}.`);

  return app;
}

/**
 * The dates are left out because they are made up: half are after 2026, some
 * by centuries, and they contradict the text. A thread about an outage on
 * 2026-02-14 is dated 2099.
 */
function slackThread({ json }: BenchmarkItem) {
  const messages = threadMessages({
    text: contentFields(json)
      .flatMap((field) => listOf(json, field))
      .map(withLineBreaks)
      .join("\n"),
    participants: listOf(json, "participants"),
  });
  const channel = textOf(json, "channel");

  return {
    folder: channel,
    record: {
      title: `Thread in #${channel}: ${beginning(messages[0]?.text ?? "")}`,
      author: null,
      createdAt: null,
      updatedAt: null,
      tags: [],
      body: null,
      messages,
    },
  };
}

function pullRequest({ json }: BenchmarkItem) {
  const repo = textOf(json, "repo");
  const messages = comments(json);

  return {
    folder: repo,
    record: {
      title: `Pull Request #${textOf(json, "pr_number")} [${repo}]: ${textOf(json, "title")}`,
      author: textOf(json, "author") || null,
      createdAt: dayOrTime(textOf(json, "created_at")),
      updatedAt: latestTime({
        json,
        fields: ["created_at", "updated_at", "merged_at"],
        messages,
      }),
      tags: [
        ...keyedTags({
          status: mappings.github.values.state[textOf(json, "state")],
          author: textOf(json, "author"),
        }),
        ...labels(json),
      ],
      body: body(json, {
        Reviewers: listOf(json, "reviewers"),
        "Linked issues": [
          ...listOf(json, "linked_linear"),
          ...listOf(json, "linked_jira"),
        ],
        "Base branch": listOf(json, "base_branch"),
        "Merge method": listOf(json, "merge_method"),
        Merged: listOf(json, "merged_at"),
      }),
      messages,
    },
  };
}

function ticket({ json }: BenchmarkItem) {
  const messages = comments(json);
  const { status, priority } = mappings.jira.values;

  return {
    folder: textOf(json, "project"),
    record: {
      title: `${textOf(json, "key")}: ${textOf(json, "summary")}`,
      author: textOf(json, "reporter") || null,
      createdAt: dayOrTime(textOf(json, "created_at")),
      updatedAt: latestTime({
        json,
        fields: ["created_at", "updated_at"],
        messages,
      }),
      tags: [
        ...keyedTags({
          status: status[textOf(json, "status")],
          priority: priority[textOf(json, "priority")],
          assignee: textOf(json, "assignee"),
          author: textOf(json, "reporter"),
          customer: textOf(json, "customer_company"),
        }),
        ...labels(json),
      ],
      body: body(json, {
        Type: listOf(json, "issue_type"),
        Severity: listOf(json, "severity"),
        Components: listOf(json, "components"),
        Environment: listOf(json, "environment"),
        "Customer tier": listOf(json, "customer_tier"),
        "SLA due": listOf(json, "sla_due_at"),
        "Linked issues": listOf(json, "linked_issues"),
        "Pull requests": [
          ...listOf(json, "related_github_prs"),
          ...listOf(json, "linked_github_prs"),
        ],
        Pages: listOf(json, "related_confluence_pages"),
      }),
      messages,
    },
  };
}

function page({ path, json }: BenchmarkItem) {
  const space = textOf(json, "space");
  // Some pages were moved on purpose: `original_location` is where they belong.
  const folders = (textOf(json, "original_location") || path)
    .split("/")
    .slice(1, -1);

  return {
    folder: folders[0] === space ? folders.join("/") : space,
    record: {
      title: textOf(json, "title"),
      author: textOf(json, "author") || null,
      createdAt: dayOrTime(textOf(json, "created_at")),
      updatedAt: latestTime({
        json,
        fields: ["created_at", "last_updated"],
        messages: [],
      }),
      tags: [...keyedTags({ author: textOf(json, "author") }), ...labels(json)],
      body: body(json, {
        "Owner team": listOf(json, "owner_team"),
        Reviewers: listOf(json, "reviewers"),
        Status: listOf(json, "status"),
        Confidentiality: listOf(json, "confidentiality"),
        "Related pages": listOf(json, "related_pages"),
      }),
      messages: [],
    },
  };
}

/** The fields an item is mostly text in, by the first that it has. */
const mainFields = ["description", "body", "content", "document", "doc_body"];

/** Lists of comments, which become messages and not text of the body. */
const commentField =
  /comment|conversation|review_thread|^reviews$|discussion|review_timeline/i;

/**
 * The item's main text, then its facts, then every other text field. Each
 * after the first has a `#` heading: it closes any heading the text before it
 * left open, which would otherwise head the facts too.
 *
 * A fact is what people ask about but nobody filters by, such as reviewers.
 */
function body(
  json: Record<string, unknown>,
  facts: Record<string, string[]>,
): string | null {
  const fields = contentFields(json).filter(
    (field) => !isComments(json, field),
  );
  const mainField = mainFields.find((field) => fields.includes(field));

  const factLines = Object.entries(facts)
    .filter(([, values]) => values.length > 0)
    .map(([name, values]) => `${name}: ${values.join(", ")}`);
  const sections = [
    { heading: "Details", text: factLines.join("\n") },
    ...fields
      .filter((field) => field !== mainField)
      .map((field) => ({
        heading: capitalized(field.replaceAll("_", " ")),
        text: contentText(json[field]),
      })),
  ]
    .filter(({ text }) => text !== "")
    .map(({ heading, text }) => `# ${heading}\n\n${text}`);

  const mainText = mainField ? contentText(json[mainField]) : "";
  return [mainText, ...sections].filter(Boolean).join("\n\n") || null;
}

/** The item's text fields: every item has other ones, and lists them. */
function contentFields(json: Record<string, unknown>): string[] {
  return listOf(json, "content_field_names");
}

function isComments(json: Record<string, unknown>, field: string): boolean {
  return commentField.test(field) && Array.isArray(json[field]);
}

function comments(json: Record<string, unknown>): AppRecord["messages"] {
  return contentFields(json)
    .filter((field) => isComments(json, field))
    .flatMap((field) => listOf(json, field))
    .map((comment) => commentMessage(withLineBreaks(comment)));
}

/**
 * Splits `2026-03-12 11:03 - Liam O'Connor (SRE): text` and its many
 * variants. The data has hundreds of forms of header, so the limits here were
 * set on real ones. A header it can't read stays in the text.
 */
function commentMessage(comment: string): AppRecord["messages"][number] {
  const unread = { author: null, at: null, text: comment };
  const parts = /^([^\n]{1,90}?)(?::\s+|:?\n)([\s\S]+)$/.exec(comment);
  if (!parts) return unread;

  const [, header, text] = parts;
  const date =
    /(?:\bon )?(\d{4}-\d\d-\d\d)(?:[ T](\d\d:\d\d)(?::\d\d)?)?\s*(Z|UTC|GMT|PST|PDT|PT|EST|EDT|ET|CET)?/.exec(
      header,
    );
  const author = header
    .replace(date?.[0] ?? "", " ")
    .replace(/\[\s*\]|\(\s*\)/g, " ")
    .replace(/^[\s\-–—|,.\]]+|[\s\-–—|,[]+$/g, "")
    .replace(/\s+/g, " ")
    .replace(/^\((.*)\)$/, "$1");

  const isName =
    /^[\p{L}@]/u.test(author) &&
    author.length <= 60 &&
    author.split(" ").length <= 7 &&
    !/["`]|[.;!?]\s/.test(author);
  if (!isName) return unread;

  const [, day, time, zone] = date ?? [];
  const at = [day, time, time && (zone === "Z" ? "UTC" : zone)];
  return {
    author,
    at: at.filter(Boolean).join(" ") || null,
    text: text.trim(),
  };
}

/**
 * Splits a thread, which is one text of `Name: text` lines. A line starts a
 * message only when the name is a participant's, so "Note: …" doesn't. The
 * data has no time for single messages.
 */
function threadMessages({
  text,
  participants,
}: {
  text: string;
  participants: string[];
}): AppRecord["messages"] {
  const names = new Set(participants.map(nameWithoutRole));
  const messages: AppRecord["messages"] = [];
  for (const line of text.split("\n")) {
    const [, name, rest] = /^\s*([^:]{1,40}):(.*)$/.exec(line) ?? [];
    const last = messages.at(-1);
    if (name && names.has(nameWithoutRole(name))) {
      messages.push({ author: name.trim(), at: null, text: rest.trim() });
    } else if (last) {
      last.text += `\n${line}`;
    } else if (line.trim() !== "") {
      messages.push({ author: null, at: null, text: line });
    }
  }

  return messages.map((message) => ({ ...message, text: message.text.trim() }));
}

/** `Priya Nair (SRE)` → `priya nair`: the role isn't always written. */
function nameWithoutRole(name: string): string {
  return name
    .replace(/\s*\([^)]*\)\s*$/, "")
    .trim()
    .toLowerCase();
}

/** A text's first 128 characters on one line, never half an emoji. */
function beginning(text: string): string {
  const characters = [...text.replace(/\s+/g, " ").trim()];
  return characters.length <= 128
    ? characters.join("")
    : `${characters.slice(0, 128).join("")}...`;
}

/** Tags with a key, for the values that say something. */
function keyedTags(values: Record<string, string>): string[] {
  return Object.entries(values)
    .filter(([, value]) => !/^(n\/a|none|unassigned)?$/i.test(value))
    .map(([key, value]) => `${key}:${value}`);
}

/** A `:` would make a label look like a tag with a key: `ci:perf`. */
function labels(json: Record<string, unknown>): string[] {
  const names = listOf(json, "labels").map((label) =>
    label.toLowerCase().replaceAll(":", "-"),
  );
  return [...new Set(names)];
}

/**
 * When the item last changed: the latest of the fields and of the comments'
 * days, because many items have comments newer than their own update date.
 */
function latestTime({
  json,
  fields,
  messages,
}: {
  json: Record<string, unknown>;
  fields: string[];
  messages: AppRecord["messages"];
}): string {
  const times = [
    ...fields.map((field) => textOf(json, field)),
    ...messages.map(({ at }) => at?.slice(0, "2026-03-12".length) ?? ""),
  ]
    .filter((time) => time !== "")
    .map(dayOrTime)
    .sort();
  return times[times.length - 1];
}

function dayOrTime(value: string): string {
  return value.includes("T") ? value : `${value}T00:00:00Z`;
}

/** A field as one trimmed text; "" when it's absent, or a list. */
function textOf(json: Record<string, unknown>, field: string): string {
  const value = json[field];
  return typeof value === "string" || typeof value === "number"
    ? String(value).trim()
    : "";
}

/** A field as a list without empty values. Some lists have one value as text. */
function listOf(json: Record<string, unknown>, field: string): string[] {
  const value = json[field];
  const values: unknown[] = Array.isArray(value) ? value : [value];
  return values
    .filter((item) => typeof item === "string" || typeof item === "number")
    .map((item) => String(item).trim())
    .filter((item) => item !== "");
}

/** A content field as Markdown: text as it is, a list as `- ` lines. */
function contentText(value: unknown): string {
  if (typeof value === "string") return withLineBreaks(value).trim();
  if (!Array.isArray(value)) return "";

  return value
    .filter((item) => typeof item === "string")
    .map((item) => `- ${withLineBreaks(item).trim().replaceAll("\n", "\n  ")}`)
    .join("\n");
}

/**
 * Some texts hold `\n` as two characters instead of line breaks, which hides
 * every paragraph. Where real line breaks outnumber them, they are part of
 * code and stay.
 */
function withLineBreaks(text: string): string {
  const literal = text.split("\\n").length;
  const real = text.split("\n").length;
  return literal > real ? text.replaceAll("\\n", "\n") : text;
}

function capitalized(text: string): string {
  return text.charAt(0).toUpperCase() + text.slice(1);
}
