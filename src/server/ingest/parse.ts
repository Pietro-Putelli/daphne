import path from "node:path";
import type { Section } from "@/server/documents";
import { parseMarkdown } from "./markdown";
import { parsePdf } from "./pdf";
import { isRecordFileName, parseRecord } from "./record";
import { parsePlainText } from "./text";

/** What a file says about itself, before the documents module adds its title section. */
export type ParsedDocument = {
  /**
   * Which parser read the file: `text/markdown`, `text/plain`,
   * `application/pdf`, or `application/json` for a record.
   */
  mimeType: string;
  title: string;
  tags: string[];
  author: string | null;
  /** Only a record can say when it was created and last changed: null for every other file. */
  createdAt: Date | null;
  sourceUpdatedAt: Date | null;
  content: Section;
};

/** Text files, read by `parseDocument`. Lower case. */
const textExtensions = [".md", ".markdown", ".txt"];

/** Whether the file is a PDF, read by `parsePdf` through Tika. */
export function isPdfFileName(fileName: string): boolean {
  return path.extname(fileName).toLowerCase() === ".pdf";
}

/** Whether ingest should download the file at all, from its name. */
export function isSupportedFileName(fileName: string): boolean {
  const extension = path.extname(fileName).toLowerCase();
  return (
    textExtensions.includes(extension) ||
    isPdfFileName(fileName) ||
    isRecordFileName(fileName)
  );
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
  | { kind: "invalid-front-matter"; reason: string }
  /** A `.record.json` file that isn't an `AppRecord`. */
  | { kind: "invalid-record"; reason: string }
  /** A PDF Tika refused, e.g. encrypted or broken. */
  | { kind: "extraction-failed"; reason: string }
  /** A PDF with no text on any page: a scan, when OCR is off. */
  | { kind: "no-text" };

/**
 * Turns any supported file into a section tree: PDFs through Tika
 * (`parsePdf`, which throws `ExtractionError` when Tika can't be reached),
 * text files through `parseDocument`.
 */
export async function parseFile({
  fileName,
  bytes,
  ocrEnabled,
}: {
  fileName: string;
  bytes: Uint8Array;
  ocrEnabled: boolean;
}): Promise<ParseResult> {
  return isPdfFileName(fileName)
    ? parsePdf({ fileName, bytes, ocrEnabled })
    : parseDocument({ fileName, bytes });
}

/**
 * Turns a text file's bytes into a section tree, choosing the parser by the
 * file's name: a `.json` file is read only when it is a `.record.json`. Text
 * files must be UTF-8. PDFs are `unsupported-type` here: they need Tika,
 * through `parseFile`.
 */
export function parseDocument({
  fileName,
  bytes,
}: {
  fileName: string;
  bytes: Uint8Array;
}): ParseResult {
  const extension = path.extname(fileName).toLowerCase();
  const isRecord = isRecordFileName(fileName);
  if (!isRecord && !textExtensions.includes(extension)) {
    return { kind: "unsupported-type" };
  }

  let text: string;
  try {
    // Strips a UTF-8 byte-order mark; `fatal` rejects invalid UTF-8 instead of
    // silently replacing it.
    text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    return { kind: "invalid-encoding" };
  }

  text = text.replace(/\r\n?/g, "\n");

  if (isRecord) return parseRecord(text);
  return extension === ".txt"
    ? parsePlainText({ text, fileName })
    : parseMarkdown({ text, fileName });
}

/** Why a file has no section tree, for logs: never quotes its text. */
export function parseProblem(
  parsed: Exclude<ParseResult, { kind: "parsed" }>,
): string {
  switch (parsed.kind) {
    case "invalid-front-matter":
      return `invalid front matter: ${parsed.reason}`;
    case "invalid-record":
      return `invalid record: ${parsed.reason}`;
    case "extraction-failed":
      return `text extraction failed: ${parsed.reason}`;
    case "no-text":
      return "no text extracted (a scan? enable OCR for the data source)";
    default:
      return parsed.kind;
  }
}
