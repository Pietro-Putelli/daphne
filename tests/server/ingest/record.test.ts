import { describe, expect, test } from "bun:test";
import {
  renderDocumentTree,
  splitDocument,
  tokenizerFor,
} from "@/server/documents";
import { parseDocument, type AppRecord } from "@/server/ingest";

// Records as ingest reads them. Expected values come from "App data: records"
// and "Encoding" in docs/ingestion.md.

/** A ticket as its file holds it, with some of its fields changed. */
function recordFile(changes: Record<string, unknown>): string {
  const record: AppRecord = {
    title: "INT-4928: Badge readers return 500",
    author: "Maya Chen",
    createdAt: "2026-03-10T00:00:00Z",
    updatedAt: "2026-03-13T00:00:00Z",
    tags: ["status:in_progress", "assignee:Liam Chen", "badge"],
    body: "Two doors reject every badge.",
    messages: [],
  };

  return JSON.stringify({ ...record, ...changes });
}

function parse(text: string) {
  return parseDocument({
    fileName: "INT-4928.record.json",
    bytes: new TextEncoder().encode(text),
  });
}

/** The texts that are embedded for a record, at the default chunk size. */
function chunkTexts(text: string): string[] {
  const parsed = parse(text);
  if (parsed.kind !== "parsed") throw new Error(`Not parsed: ${parsed.kind}`);

  const tokenizer = tokenizerFor("text-embedding-3-large");
  if (tokenizer === null) throw new Error("No tokenizer for the model.");

  const split = splitDocument({
    tree: renderDocumentTree(parsed.document),
    tokenizer,
    maxTokens: 512,
  });
  if (split.kind !== "split") throw new Error(`Not split: ${split.kind}`);

  return split.chunks.map((chunk) => chunk.text);
}

describe("a record", () => {
  test("becomes text that says who wrote what and when, as it was typed", () => {
    const chunks = chunkTexts(
      recordFile({
        createdAt: "2026-03-10T09:00:00-08:00",
        body: "# Summary\n\nTwo doors reject every badge.",
        messages: [
          {
            author: "Priya Nair",
            at: "2026-03-11 09:24",
            text: "# not a heading\r\n\r\n* Reproduced on *two* doors.",
          },
          { author: "Liam Chen", at: null, text: "Rolled back the change." },
          { author: null, at: "2026-03-12", text: "Closed as a duplicate." },
        ],
      }),
    );

    // The page's own first heading stays, and the tags are not in the text.
    expect(chunks).toEqual([
      [
        "$title: INT-4928: Badge readers return 500",
        "$author: Maya Chen",
        "$created: 2026-03-10",
        "# Summary",
        "Two doors reject every badge.",
        ">> Priya Nair [2026-03-11 09:24]:",
        "# not a heading",
        "* Reproduced on *two* doors.",
        ">> Liam Chen:",
        "Rolled back the change.",
        ">> Unknown author [2026-03-12]:",
        "Closed as a duplicate.",
        "",
      ].join("\n"),
    ]);
  });

  test("of a thread, which has no author or date of its own, shows only its messages'", () => {
    const chunks = chunkTexts(
      recordFile({
        title: "Thread in #incidents",
        author: null,
        createdAt: null,
        updatedAt: null,
        tags: [],
        body: null,
        messages: [
          { author: "Priya Nair", at: null, text: "It is down." },
          { author: "Liam Chen", at: "2026-03-11", text: "Which door?" },
          { author: "Ana", at: "2026-03-11 09:24 PT", text: "Both." },
        ],
      }),
    );

    expect(chunks).toEqual([
      [
        "$title: Thread in #incidents",
        ">> Priya Nair:",
        "It is down.",
        ">> Liam Chen [2026-03-11]:",
        "Which door?",
        ">> Ana [2026-03-11 09:24 PT]:",
        "Both.",
        "",
      ].join("\n"),
    ]);
  });

  test("names the author on every piece of a message that is cut", () => {
    const chunks = chunkTexts(
      recordFile({
        body: null,
        messages: [
          {
            author: "Priya Nair",
            at: "2026-03-11 09:24",
            text: "The reader rejects the badge again. ".repeat(150),
          },
        ],
      }),
    );

    expect(chunks.length).toBeGreaterThan(1);
    for (const chunk of chunks) {
      expect(chunk).toStartWith(
        "$title: INT-4928: Badge readers return 500\n" +
          "$author: Maya Chen\n$created: 2026-03-10\n" +
          ">> Priya Nair [2026-03-11 09:24]:\n",
      );
    }
  });

  test("with a wrong field isn't parsed, and the reason names the field but never quotes it", () => {
    const message = { author: "Ana", at: null, text: "Fine." };
    const fields = [
      "title",
      "author",
      "createdAt",
      "updatedAt",
      "tags",
      "body",
      "messages",
    ];
    // A misspelled field is a missing one.
    const misspelled = fields.map((field): [string, string] => [
      field,
      recordFile({ [field]: undefined, [`${field}s`]: "hush" }),
    ]);
    const cases: [field: string, file: string][] = [
      ["JSON", '{ "title": hush }'],
      ["title", recordFile({ title: " " })],
      ["body", recordFile({ body: ["hush"] })],
      // 30 February: read as a date, it would become 2 March.
      ["createdAt", recordFile({ createdAt: "2026-02-30T00:00:00Z" })],
      ["updatedAt", recordFile({ updatedAt: "2026-03-13" })],
      ...misspelled,
      ["tags[1]", recordFile({ tags: ["badge", "status:hush"] })],
      ["tags[1]", recordFile({ tags: ["badge", "status:Done"] })],
      ["tags[1]", recordFile({ tags: ["badge", "status:undone"] })],
      ["tags[1]", recordFile({ tags: ["badge", "priority:hush"] })],
      ["tags[1]", recordFile({ tags: ["badge", "hush:ops"] })],
      ["tags[1]", recordFile({ tags: ["badge", "HUSH"] })],
      [
        "messages[1].at",
        recordFile({ messages: [message, { ...message, at: "hush" }] }),
      ],
      [
        "messages[1].text",
        recordFile({ messages: [message, { ...message, text: undefined }] }),
      ],
      [
        "messages[1].author",
        recordFile({ messages: [message, { at: null, text: "hush" }] }),
      ],
    ];

    for (const [field, file] of cases) {
      const result = parse(file);
      const reason = result.kind === "invalid-record" ? result.reason : "";

      expect({ file, kind: result.kind }).toEqual({
        file,
        kind: "invalid-record",
      });
      expect(reason).toContain(field);
      expect(reason.toLowerCase()).not.toContain("hush");
    }
  });

  test("with a character that a store refuses loses that character, not its whole text", () => {
    const parsed = parse(
      recordFile({
        title: "Cut inside an emoji \ud83d",
        tags: ["on\u0000call"],
        messages: [
          {
            author: "A\u0000na",
            at: null,
            text: "ok 😀 \u0000\u0000\u0000 \ude00 done",
          },
        ],
      }),
    );
    if (parsed.kind !== "parsed") throw new Error(`Not parsed: ${parsed.kind}`);

    // A run of NULs becomes one "�": thousands of the same character in a row
    // would hold up the tokenizer.
    const { title, tags, content } = parsed.document;
    expect(title).toBe("Cut inside an emoji \ufffd");
    expect(tags).toEqual(["on\ufffdcall"]);
    expect(content.sections.at(-1)).toMatchObject({
      prefix: ">> A\ufffdna:\n",
      sections: [{ content: "ok 😀 \ufffd \ufffd done\n" }],
    });
  });
});
