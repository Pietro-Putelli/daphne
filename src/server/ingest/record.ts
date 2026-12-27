import { closedListProblem, tagKey, type Section } from "@/server/documents";
import { parseZonedTime } from "../zoned-time";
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
 * in `tags`: changing a tag embeds nothing, and a tag can be filtered by.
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
  /** Null when the app names nobody, e.g. because the account was deleted. */
  author: string | null;
  /** As people read it: `2026-03-11`, `2026-03-11 09:24` or `2026-03-11 09:24 PT`. */
  at: string | null;
  text: string;
};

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
      : markdownSections({ text: record.body, title })),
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

/**
 * A message without an author gets a heading too: without one it would read as
 * the end of the message above it, in that author's words.
 */
function messageSection({ author, at, text }: AppMessage): Section {
  const name = author?.replace(/\s+/g, " ").trim() ?? "Unknown author";
  return {
    prefix: at === null ? `>> ${name}:\n` : `>> ${name} [${at}]:\n`,
    content: null,
    sections: paragraphSections(text),
  };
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
      typeof value === "string" ? cleanText(value) : value,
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
 * Undoes what a JSON escape can put in a text, where the file's own checks
 * don't see it. Windows line endings become `\n`. Two things become "�": NUL,
 * which Postgres refuses, and half an emoji, which Qdrant refuses and a
 * program leaves when it cuts text by length. Either would stop the
 * document's write halfway, or fail every answer that quotes the text.
 *
 * A run of NULs, as in a pasted binary dump, becomes one "�": the tokenizer
 * takes seconds on thousands of the same character, and nothing can stop it.
 */
function cleanText(text: string): string {
  return text.toWellFormed().replace(/\0+/g, "\uFFFD").replace(/\r\n?/g, "\n");
}

/** What is wrong with the tag, to follow its position: ` must be lower case`. */
function tagProblem(tag: string): string | null {
  if (!tag.includes(":")) {
    return tag === tag.toLowerCase() ? null : " must be lower case";
  }
  if (tagKey(tag) === null) return " has an unknown key";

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
  return parseZonedTime(value) !== null;
}
