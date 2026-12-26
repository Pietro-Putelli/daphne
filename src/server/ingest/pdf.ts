import type { Section } from "@/server/documents";
import { Parser } from "htmlparser2";
import { tikaUrl } from "../env";
import type { ParseResult } from "./parse";

// PDF text comes from Apache Tika (compose.yaml). Tika's HTML handler keeps
// the page structure: each page is a `<div class="page">`, and each becomes
// one section of the document, headed `$pdfPage: n/N` so every chunk says
// which page it came from. Tika recovers no headings, so pages are flat.

/**
 * How long ingest waits for Tika's answer. OCR of a long scan can take
 * minutes. Tika itself sets no limit: with `noFork` (tika-config.xml) it
 * ignores `X-Tika-Timeout-Millis`, so a parse cut off here keeps one of
 * Tika's threads busy until it finishes or Tika restarts.
 */
const requestTimeoutMs = 5 * 60_000;

/** Attempts per request when Tika can't be reached, the first included. */
const attempts = 3;

/**
 * Tika could not be reached after every retry. Ingest reports the file failed
 * and does not retry it again at once.
 */
export class ExtractionError extends Error {
  override name = "ExtractionError";
}

type Page = { pageNumber: number; content: string };

/** Elements whose text starts on a line of its own. */
const blockTags = new Set([
  "p",
  "div",
  "br",
  "li",
  "tr",
  "td",
  "th",
  "h1",
  "h2",
  "h3",
  "h4",
  "h5",
  "h6",
]);

/**
 * Turns a PDF into a section tree, one section per page with text. The title
 * is the PDF's own title (`dc:title`) when it has one, else the file name.
 *
 * Returns `extraction-failed` when Tika answers with an error (an encrypted or
 * broken PDF) or takes longer than 5 minutes, and `no-text` when no page has
 * text: a scan, unless `ocrEnabled` lets Tika read the page images. Throws
 * `ExtractionError` when Tika can't be reached.
 */
export async function parsePdf({
  fileName,
  bytes,
  ocrEnabled,
}: {
  fileName: string;
  bytes: Uint8Array;
  ocrEnabled: boolean;
}): Promise<ParseResult> {
  const response = await requestTika({ bytes, ocrEnabled });
  if (response === "timed-out") {
    // Tika is busy with this file, not down: sending it again would only
    // queue a second copy, so it is this file's failure.
    return {
      kind: "extraction-failed",
      reason: "Tika took longer than 5 minutes",
    };
  }
  if (!response.ok) {
    await response.body?.cancel();
    return {
      kind: "extraction-failed",
      reason: `Tika answered HTTP ${response.status}`,
    };
  }

  // A body cut short (Tika restarting) or not JSON is this file's failure,
  // not a reason to download and extract it again at once.
  let body: unknown;
  try {
    body = await response.json();
  } catch {
    return { kind: "extraction-failed", reason: "unreadable Tika response" };
  }

  // The request's Content-Type makes Tika use its PDF parser whatever the
  // bytes are: a file named .pdf that isn't one comes back as an HTTP error.
  const html = field(body, "X-TIKA:content");
  if (typeof html !== "string") {
    return { kind: "extraction-failed", reason: "unexpected Tika response" };
  }

  const { pages, pageCount } = splitPages(html);
  if (pages.length === 0) return { kind: "no-text" };

  const title = field(body, "dc:title");
  const content: Section = {
    prefix: null,
    content: null,
    sections: pages.map((page) => ({
      prefix: `\n$pdfPage: ${page.pageNumber}/${pageCount}\n`,
      // Long runs of line breaks carry no meaning and cost tokens; lines
      // holding only spaces count as empty.
      content: `${page.content.replace(/\n[ \t]+(?=\n)/g, "\n").replace(/\n{5,}/g, "\n\n")}\n`,
      sections: [],
    })),
  };

  return {
    kind: "parsed",
    document: {
      mimeType: "application/pdf",
      title:
        typeof title === "string" && title.trim() ? title.trim() : fileName,
      tags: [],
      author: null,
      createdAt: null,
      sourceUpdatedAt: null,
      content,
    },
  };
}

/**
 * Sends the PDF to Tika, retrying only when the request itself fails (Tika
 * down or restarting), waiting 1 s, then 4 s. An HTTP error is Tika's answer
 * about this file and is returned as it is; so is a timeout, as "timed-out".
 */
async function requestTika({
  bytes,
  ocrEnabled,
}: {
  bytes: Uint8Array;
  ocrEnabled: boolean;
}): Promise<Response | "timed-out"> {
  const url = new URL("tika/html", tikaUrl(process.env.TIKA_URL));
  for (let attempt = 1; ; attempt++) {
    try {
      return await fetch(url, {
        method: "PUT",
        headers: {
          Accept: "application/json",
          "Content-Type": "application/pdf",
          // `auto` OCRs only pages without enough text.
          "X-Tika-PDFOcrStrategy": ocrEnabled ? "auto" : "no_ocr",
        },
        // A copy, typed as backed by a plain ArrayBuffer, as fetch requires.
        body: new Uint8Array(bytes),
        signal: AbortSignal.timeout(requestTimeoutMs),
      });
    } catch (error) {
      if (error instanceof Error && error.name === "TimeoutError") {
        return "timed-out";
      }
      if (attempt === attempts) {
        const name = error instanceof Error ? error.name : "unknown error";
        throw new ExtractionError(
          `Tika unreachable after ${attempt} attempts (${name}).`,
        );
      }

      await Bun.sleep(1000 * attempt ** 2);
    }
  }
}

/**
 * The text of each `<div class="page">`, numbered by its position among all
 * pages; pages without text are left out. `pageCount` counts every page, so
 * `$pdfPage: 3/4` means the PDF's third page of four even when page 2 was
 * blank. Blocks start new lines; runs of spaces become one.
 */
function splitPages(html: string): { pages: Page[]; pageCount: number } {
  const pages: Page[] = [];
  let pageCount = 0;
  let text = "";
  // Open elements inside the current page, the page itself included; 0 when
  // outside any page. Pages don't nest.
  let depth = 0;

  const parser = new Parser(
    {
      onopentag(name, attributes) {
        if (depth === 0 && name === "div" && attributes.class === "page") {
          pageCount++;
          text = "";
          depth = 1;
        } else if (depth > 0) {
          depth++;
          // A new block starts a new line, so text of adjacent paragraphs
          // never runs together.
          if (blockTags.has(name)) text += "\n";
        }
      },
      ontext(piece) {
        // Pieces are joined as they come: the parser hands a decoded entity
        // over as its own piece ("R", "&", "D"), so trimming and spacing
        // pieces would index "R & D".
        if (depth > 0) text += piece;
      },
      onclosetag(name) {
        if (depth === 0) return;

        depth--;
        if (depth > 0 && blockTags.has(name)) text += "\n";

        if (depth === 0) {
          const content = text
            .replace(/[ \t]+/g, " ")
            .replace(/ ?\n ?/g, "\n")
            .trim();
          if (content) pages.push({ pageNumber: pageCount, content });
        }
      },
    },
    { decodeEntities: true },
  );

  parser.write(html);
  parser.end();

  return { pages, pageCount };
}

function field(body: unknown, name: string): unknown {
  return typeof body === "object" && body !== null
    ? Reflect.get(body, name)
    : undefined;
}
