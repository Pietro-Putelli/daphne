import { closedListProblem, tagKeys, type Section } from "@/server/documents";
import { markdownSections } from "./markdown";
import type { ParseResult } from "./parse";
import { paragraphSections } from "./text";

/**
 * One item of an app (a Slack thread, a pull request, a ticket, a page), as a
 * `.record.json` file holds it. Every app uses this one format, so ingest
 * knows nothing about any of them: whatever writes the file maps the app's
 * own fields to these.
 *
 * What never changes goes in the text. What changes, such as a status, goes
 * in `tags`: every chunk's text is hashed, so a status in the text would
 * embed the whole item again each time it moved.
 *
 * Every field must be present, so a misspelled one is reported, not lost.
 */
export type AppRecord = {
  title: string;
  /** Who wrote `body`. Null when nobody did, e.g. a Slack thread. */
  author: string | null;
  /** ISO 8601 with a zone, like `updatedAt`. Null when nobody knows. */
  createdAt: string | null;
  /** Null when nobody knows: the file's upload time then stands in for it. */
  updatedAt: string | null;
  /** `<key>:<value>` with a key of `tagKeys`, or a lower-case label. */
  tags: string[];
  /** Markdown. */
  body: string | null;
  /** Plain text: a `#` or `*` in a message is what its author typed. */
  messages: AppMessage[];
};

type AppMessage = {
  author: string | null;
  /** As people read it: `2026-03-11`, `2026-03-11 09:24` or `2026-03-11 09:24 PT`. */
  at: string | null;
  text: string;
};

const zonedTime =
  /^\d{4}-\d\d-\d\dT\d\d:\d\d(:\d\d(\.\d+)?)?(Z|[+-]\d\d:\d\d)$/;
const messageTime = /^\d{4}-\d\d-\d\d( \d\d:\d\d( [A-Z]+)?)?$/;

export function isRecordFileName(fileName: string): boolean {
  return fileName.toLowerCase().endsWith(".record.json");
}

/**
 * Builds the section tree of a record: the body's own sections, then one
 * section per message, headed by who wrote it and when. The splitter repeats
 * a heading on every chunk below it, so a message cut in two never loses its
 * author.
 */
export function parseRecord(text: string): ParseResult {
  const read = readRecord(text);
  if (read.kind === "invalid") {
    return { kind: "invalid-record", reason: read.reason };
  }

  const { record } = read;
  const title = record.title.trim();
  const sections = [
    ...(record.body === null
      ? []
      : markdownSections({ text: withLineFeeds(record.body), title })),
    ...record.messages
      .map(messageSection)
      .filter((section) => section.sections.length > 0),
  ];
  if (sections.length === 0) return { kind: "empty" };

  return {
    kind: "parsed",
    document: {
      mimeType: "application/json",
      title,
      tags: record.tags,
      author: record.author,
      createdAt: record.createdAt === null ? null : new Date(record.createdAt),
      sourceUpdatedAt:
        record.updatedAt === null ? null : new Date(record.updatedAt),
      content: { prefix: null, content: null, sections },
    },
  };
}

function messageSection({ author, at, text }: AppMessage): Section {
  const heading = [author?.replace(/\s+/g, " ").trim(), at && `[${at}]`];
  return {
    prefix: author && `>> ${heading.filter(Boolean).join(" ")}:\n`,
    content: null,
    sections: paragraphSections(withLineFeeds(text)),
  };
}

/** The file's own line endings are already `\n`; those inside a JSON string aren't. */
function withLineFeeds(text: string): string {
  return text.replace(/\r\n?/g, "\n");
}

type Invalid = { kind: "invalid"; reason: string };

/**
 * Checks a record's fields. A reason names the field and its position, never
 * its text, which is source text and must not reach logs.
 */
function readRecord(
  text: string,
): { kind: "valid"; record: AppRecord } | Invalid {
  let data: unknown;
  try {
    data = JSON.parse(text, (_key, value: unknown) =>
      typeof value === "string" ? storableText(value) : value,
    );
  } catch {
    // The parser's message can quote the file.
    return invalid("not JSON");
  }

  if (!isObject(data)) return invalid("not an object");

  const { title, author, createdAt, updatedAt, tags, body, messages } = data;
  if (!isFilledText(title)) return invalid("title must be non-empty text");
  if (author !== null && !isFilledText(author)) {
    return invalid("author must be non-empty text or null");
  }
  if (createdAt !== null && !isZonedTime(createdAt)) {
    return invalid("createdAt must be an ISO 8601 time with a zone, or null");
  }
  if (updatedAt !== null && !isZonedTime(updatedAt)) {
    return invalid("updatedAt must be an ISO 8601 time with a zone, or null");
  }
  if (body !== null && typeof body !== "string") {
    return invalid("body must be text or null");
  }

  if (!Array.isArray(tags) || !tags.every(isFilledText)) {
    return invalid("tags must be a list of non-empty text");
  }
  for (const [index, tag] of tags.entries()) {
    const problem = tagProblem(tag);
    if (problem) return invalid(`tags[${index}]${problem}`);
  }

  if (!Array.isArray(messages)) return invalid("messages must be a list");
  const readMessages: AppMessage[] = [];
  for (const [index, value] of messages.entries()) {
    const read = readMessage(value);
    if (read.kind === "invalid") {
      return invalid(`messages[${index}]${read.reason}`);
    }

    readMessages.push(read.message);
  }

  return {
    kind: "valid",
    record: {
      title,
      author,
      createdAt,
      updatedAt,
      tags,
      body,
      messages: readMessages,
    },
  };
}

/**
 * Replaces with "�" what a JSON escape can hold and the stores refuse: NUL,
 * and half an emoji, which a program leaves when it cuts text by length.
 * Qdrant or Postgres would fail on it halfway through writing the document,
 * and again on every run.
 */
function storableText(text: string): string {
  return text.toWellFormed().replaceAll("\0", "\uFFFD");
}

/** What is wrong with the tag, to follow its position: ` must be lower case`. */
function tagProblem(tag: string): string | null {
  if (!tag.includes(":")) {
    return tag === tag.toLowerCase() ? null : " must be lower case";
  }
  if (!tagKeys.some((key) => tag.startsWith(`${key}:`))) {
    return " has an unknown key";
  }

  const problem = closedListProblem(tag);
  return problem && `: ${problem}`;
}

/** An invalid message's reason follows its position: `.text must be text`. */
function readMessage(
  value: unknown,
): { kind: "valid"; message: AppMessage } | Invalid {
  if (!isObject(value)) return invalid(" must be an object");

  const { author, at, text } = value;
  if (author !== null && !isFilledText(author)) {
    return invalid(".author must be non-empty text or null");
  }
  if (at !== null && !(typeof at === "string" && messageTime.test(at))) {
    return invalid(".at must be a day, optionally with a time and a zone");
  }
  if (typeof text !== "string") return invalid(".text must be text");

  return { kind: "valid", message: { author, at, text } };
}

function invalid(reason: string): Invalid {
  return { kind: "invalid", reason };
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isFilledText(value: unknown): value is string {
  return typeof value === "string" && value.trim() !== "";
}

function isZonedTime(value: unknown): value is string {
  return (
    typeof value === "string" &&
    zonedTime.test(value) &&
    !Number.isNaN(Date.parse(value))
  );
}
