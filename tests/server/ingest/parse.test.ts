import { describe, expect, test } from "bun:test";
import { parseDocument, type ParsedDocument } from "@/server/ingest";

function parse(fileName: string, text: string) {
  return parseDocument({ fileName, bytes: new TextEncoder().encode(text) });
}

function parsed(fileName: string, text: string): ParsedDocument {
  const result = parse(fileName, text);
  if (result.kind !== "parsed") throw new Error(`Not parsed: ${result.kind}`);

  return result.document;
}

describe("parseDocument", () => {
  test("the title is the front matter title, else the first # heading, else the file name", () => {
    expect(
      parsed("a.md", "---\ntitle: Chosen\n---\n# Heading\n\nText.").title,
    ).toBe("Chosen");
    expect(parsed("a.md", "# Heading\n\nText.").title).toBe("Heading");
    expect(parsed("notes.md", "Text only.").title).toBe("notes.md");
  });

  test("# and ## open nested sections; deeper headings and blocks are content", () => {
    const document = parsed(
      "guide.md",
      "# Guide\n\nIntro.\n\n## Setup\n\nInstall.\n\n### Detail\n\nMore.\n\n# Next\n\nLast.\n",
    );

    // The # heading that gave the title is not repeated in the tree.
    expect(document.content).toEqual({
      prefix: null,
      content: null,
      sections: [
        { prefix: null, content: "Intro.\n", sections: [] },
        {
          prefix: "## Setup\n",
          content: null,
          sections: [
            { prefix: null, content: "Install.\n", sections: [] },
            { prefix: null, content: "### Detail\n", sections: [] },
            { prefix: null, content: "More.\n", sections: [] },
          ],
        },
        {
          prefix: "# Next\n",
          content: null,
          sections: [{ prefix: null, content: "Last.\n", sections: [] }],
        },
      ],
    });
  });

  test("plain text gives one section per paragraph, titled by the file name", () => {
    const document = parsed(
      "owners.txt",
      "Ledger: platform\nPayments: core\n\n\nSearch: search team\n",
    );

    expect(document.title).toBe("owners.txt");
    expect(document.content.sections).toEqual([
      {
        prefix: null,
        content: "Ledger: platform\nPayments: core\n",
        sections: [],
      },
      { prefix: null, content: "Search: search team\n", sections: [] },
    ]);
  });

  test("front matter gives tags and author, and rejects wrong types", () => {
    const document = parsed(
      "a.md",
      "---\ntitle: T\ntags: [ops, db]\nauthor: Platform team\n---\n\nText.",
    );

    expect(document.tags).toEqual(["ops", "db"]);
    expect(document.author).toBe("Platform team");
    expect(parse("a.md", "---\ntags: ops\n---\n\nText.").kind).toBe(
      "invalid-front-matter",
    );
    expect(parse("a.md", "---\ntitle: [a, b]\n---\n\nText.").kind).toBe(
      "invalid-front-matter",
    );
  });

  test("unsupported, undecodable and empty files are reported, not parsed", () => {
    expect(parse("scan.pdf", "%PDF-1.7").kind).toBe("unsupported-type");
    expect(
      parseDocument({
        fileName: "a.md",
        bytes: new Uint8Array([0xff, 0xfe, 0x41]),
      }).kind,
    ).toBe("invalid-encoding");
    expect(parse("a.md", "  \n\n").kind).toBe("empty");
    expect(parse("a.md", "---\ntitle: T\n---\n").kind).toBe("empty");
    expect(parse("a.txt", "\n \n").kind).toBe("empty");
  });

  test("a byte-order mark and Windows line endings parse like plain UTF-8", () => {
    const windows = new Uint8Array([
      0xef,
      0xbb,
      0xbf,
      ...new TextEncoder().encode("# Guide\r\n\r\nLine one.\r\nLine two.\r\n"),
    ]);

    // Without the mark and the \r, the heading gives the title and is left
    // out of the tree, and the two lines stay one paragraph.
    expect(parseDocument({ fileName: "a.md", bytes: windows })).toEqual({
      kind: "parsed",
      document: {
        mimeType: "text/markdown",
        title: "Guide",
        tags: [],
        author: null,
        createdAt: null,
        sourceUpdatedAt: null,
        content: {
          prefix: null,
          content: null,
          sections: [
            { prefix: null, content: "Line one.\nLine two.\n", sections: [] },
          ],
        },
      },
    });
  });
});
