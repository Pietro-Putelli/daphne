import {
  afterEach,
  beforeEach,
  describe,
  expect,
  spyOn,
  test,
  type Mock,
} from "bun:test";
import type { Section } from "@/server/documents";
import { parseFile, type ParseResult } from "@/server/ingest";
import { setEnv } from "../../support/env";
import { fakeFetch, type FetchAnswer } from "../../support/fake-fetch";

// PDFs go to Tika, faked here by stubbing `fetch` with the JSON Tika's
// `/tika/html` endpoint answers; waits between attempts are skipped by
// stubbing `Bun.sleep`. The real Tika is exercised by the e2e test.

const originalTikaUrl = process.env.TIKA_URL;
const pdfBytes = new TextEncoder().encode("%PDF-1.7 stand-in bytes");

let fetchMock: Mock<FetchAnswer>;
let restoreFetch: () => void;
let sleepMock: Mock<typeof Bun.sleep>;

function tikaAnswer(html: string, title?: string): Response {
  return Response.json({ "X-TIKA:content": html, "dc:title": title });
}

function parsePdf(fileName = "runbook.pdf", ocrEnabled = false) {
  return parseFile({ fileName, bytes: pdfBytes, ocrEnabled });
}

function pagesOf(result: ParseResult): Section[] {
  if (result.kind !== "parsed") throw new Error(`Not parsed: ${result.kind}`);

  return result.document.content.sections;
}

beforeEach(() => {
  setEnv("TIKA_URL", "http://tika.test:9998");
  ({ answer: fetchMock, restore: restoreFetch } = fakeFetch());
  sleepMock = spyOn(Bun, "sleep").mockResolvedValue(undefined);
});

afterEach(() => {
  setEnv("TIKA_URL", originalTikaUrl);
  restoreFetch();
  sleepMock.mockRestore();
});

describe("parseFile with a PDF", () => {
  test("each page with text is a section headed by its page of all pages", async () => {
    fetchMock.mockResolvedValue(
      tikaAnswer(
        `<html><body>
          <div class="page"><p>R&amp;D   budget</p><p>Second   paragraph</p></div>
          <div class="page"><p>   </p></div>
          <div class="page"><h2>Restore</h2><ul><li>Stop writes</li><li>Promote</li></ul><p>a</p><p></p><p></p><p></p><p></p><p>b</p></div>
        </body></html>`,
      ),
    );

    const pages = pagesOf(await parsePdf());

    expect(pages.map((page) => page.prefix)).toEqual([
      "\n$pdfPage: 1/3\n",
      "\n$pdfPage: 3/3\n",
    ]);
    expect(pages[0].content).toBe("R&D budget\n\nSecond paragraph\n");
    // Blocks start lines of their own; long runs of empty lines shrink.
    expect(pages[1].content).toStartWith("Restore\n");
    expect(pages[1].content).toContain("Stop writes\n");
    expect(pages[1].content).toContain("Promote\n");
    expect(pages[1].content).not.toContain("\n\n\n\n\n");
    expect(pages[1].content).toEndWith("b\n");
  });

  test("the title is the PDF's own, else the file name", async () => {
    const page = '<div class="page"><p>Text</p></div>';
    const titles = [
      { tikaTitle: "  Disaster recovery  ", expected: "Disaster recovery" },
      { tikaTitle: "   ", expected: "runbook.pdf" },
      { tikaTitle: undefined, expected: "runbook.pdf" },
    ];

    for (const { tikaTitle, expected } of titles) {
      fetchMock.mockResolvedValueOnce(tikaAnswer(page, tikaTitle));
      const result = await parsePdf();

      if (result.kind !== "parsed") throw new Error(result.kind);
      expect(result.document.title).toBe(expected);
      expect(result.document.mimeType).toBe("application/pdf");
    }
  });

  test("Tika OCRs pages only when the data source enables it", async () => {
    const page = '<div class="page"><p>Text</p></div>';
    fetchMock.mockImplementation(async () => tikaAnswer(page));

    await parsePdf("scan.pdf", true);
    await parsePdf("scan.pdf", false);

    const strategies = fetchMock.mock.calls.map(([init]) =>
      new Headers(init?.headers).get("X-Tika-PDFOcrStrategy"),
    );
    expect(strategies).toEqual(["auto", "no_ocr"]);
  });

  test("a PDF Tika can't read fails this file without a retry", async () => {
    const answers = [
      () => new Response("Unprocessable", { status: 422 }),
      () => new Response("{ cut short", { status: 200 }),
      () => Response.json({ "dc:title": "No content field" }),
      () => {
        throw new DOMException("The operation timed out.", "TimeoutError");
      },
    ];

    for (const answer of answers) {
      fetchMock.mockReset();
      fetchMock.mockImplementation(async () => answer());

      const result = await parsePdf();

      expect(result.kind).toBe("extraction-failed");
      expect(fetchMock).toHaveBeenCalledTimes(1);
    }
  });

  test("a PDF without text on any page is reported as such", async () => {
    fetchMock.mockResolvedValue(
      tikaAnswer('<div class="page"><p> </p></div><div class="page"></div>'),
    );

    expect((await parsePdf()).kind).toBe("no-text");
  });

  test("an unreachable Tika is tried 3 times, then throws", async () => {
    fetchMock.mockImplementation(async () => {
      throw new TypeError("connection refused");
    });

    await expect(parsePdf()).rejects.toMatchObject({
      name: "ExtractionError",
    });
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });
});
