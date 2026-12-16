import path from "node:path";
import type { Section } from "@/server/core";
import { parseMarkdown } from "./markdown";
import { parsePlainText } from "./text";

/** What a file says about itself, before core adds its title section. */
export type ParsedDocument = {
  /** Which parser read the file: `text/markdown` or `text/plain`. */
  mimeType: string;
  title: string;
  tags: string[];
  author: string | null;
  content: Section;
};

/** The file extensions Daphne reads, lower case. */
const supportedExtensions = [".md", ".markdown", ".txt"];

/** Whether ingest should download the file at all, from its name. */
export function isSupportedFileName(fileName: string): boolean {
  return supportedExtensions.includes(path.extname(fileName).toLowerCase());
}

/**
 * Every outcome but `parsed` is a problem with the file, not a bug: ingest
 * reports it and moves on to the next file.
 */
export type ParseResult =
  | { kind: "parsed"; document: ParsedDocument }
  | { kind: "unsupported-type" }
  | { kind: "invalid-encoding" }
  | { kind: "empty" }
  | { kind: "invalid-front-matter"; reason: string };

/**
 * Turns a file's bytes into a section tree, choosing the parser by the file's
 * extension. Text files must be UTF-8.
 */
export function parseDocument({
  fileName,
  bytes,
}: {
  fileName: string;
  bytes: Uint8Array;
}): ParseResult {
  if (!isSupportedFileName(fileName)) return { kind: "unsupported-type" };
  const extension = path.extname(fileName).toLowerCase();

  let text: string;
  try {
    // Strips a UTF-8 byte-order mark; `fatal` rejects invalid UTF-8 instead of
    // silently replacing it.
    text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    return { kind: "invalid-encoding" };
  }
  text = text.replace(/\r\n?/g, "\n");

  return extension === ".txt"
    ? parsePlainText({ text, fileName })
    : parseMarkdown({ text, fileName });
}
