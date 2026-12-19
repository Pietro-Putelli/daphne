import { createHash } from "node:crypto";
import { describe, expect, test } from "bun:test";
import {
  sectionText,
  splitDocument,
  tokenizerFor,
  type Chunk,
  type Section,
  type Tokenizer,
} from "@/server/documents";

const modelTokenizer = tokenizerFor("text-embedding-3-large");
if (modelTokenizer === null) {
  throw new Error("No tokenizer for the model");
}
const tokenizer: Tokenizer = modelTokenizer;

function section(
  prefix: string | null,
  content: string | null,
  sections: Section[] = [],
): Section {
  return { prefix, content, sections };
}

function chunksOf(tree: Section, maxTokens: number): Chunk[] {
  const result = splitDocument({ tree, tokenizer, maxTokens });
  if (result.kind !== "split") {
    throw new Error(`Not split: ${result.kind}`);
  }

  return result.chunks;
}

/** About `count` tokens of prose: each word is one token. */
function words(count: number): string {
  return `${"word ".repeat(count).trimEnd()}\n`;
}

describe("splitDocument", () => {
  test("a document that fits is one chunk with all its text", () => {
    const tree = section("$title: Guide\n", null, [
      section("# Setup\n", "Install Bun.\n"),
      section(null, "Run the tests.\n"),
    ]);

    const chunks = chunksOf(tree, 64);

    expect(chunks.map((chunk) => chunk.text)).toEqual([sectionText(tree)]);
  });

  test("sections that don't fit together get their own chunks, each with its heading path", () => {
    const tree = section("$title: Guide\n", null, [
      section("# A\n", words(30)),
      section("# B\n", words(30)),
      section("# C\n", "Short.\n"),
    ]);

    const chunks = chunksOf(tree, 64);

    expect(chunks.map((chunk) => chunk.text)).toEqual([
      `$title: Guide\n# A\n${words(30)}`,
      `$title: Guide\n# B\n${words(30)}# C\nShort.\n`,
    ]);
    expect(chunks.map((chunk) => chunk.chunkIndex)).toEqual([0, 1]);
    for (const chunk of chunks) {
      expect(chunk.tokenCount).toBeLessThanOrEqual(64);
      expect(chunk.chunkHash).toBe(
        createHash("sha256").update(chunk.text).digest("hex"),
      );
    }
  });

  test("headings with the same text are each written before their own text", () => {
    const tree = section("$title: Chat\n", null, [
      section("> ana:\n", "Hello.\n"),
      section("> ana:\n", "Goodbye.\n"),
    ]);

    const chunks = chunksOf(tree, 64);

    expect(chunks.map((chunk) => chunk.text)).toEqual([
      "$title: Chat\n> ana:\nHello.\n> ana:\nGoodbye.\n",
    ]);
  });

  test("a block too big for a chunk is cut at sentence ends, losing nothing", () => {
    // Sentences of uneven length: equal thirds of this text end mid-sentence,
    // so only the move back to a full stop makes each piece end on one.
    const text = `${Array.from(
      { length: 100 },
      (_, i) =>
        `Step ${i} checks the replica lag${" again".repeat(i % 4)} first.`,
    ).join(" ")}\n`;
    const heading = "$title: Runbook\n## Failover\n";
    const tree = section("$title: Runbook\n", null, [
      section("## Failover\n", text),
    ]);

    const chunks = chunksOf(tree, 512);
    const bodies = chunks.map((chunk) => chunk.text.slice(heading.length));

    expect(chunks.length).toBeGreaterThan(1);

    for (const chunk of chunks) {
      expect(chunk.text.startsWith(heading)).toBe(true);
      expect(chunk.tokenCount).toBeLessThanOrEqual(512);
    }

    for (const body of bodies.slice(0, -1)) {
      expect(body).toMatch(/\.\s*$/);
    }

    expect(bodies.join("")).toBe(text);
  });

  test("a cut never splits a character spread over several tokens", () => {
    // No sentence ends, so the cuts fall wherever the even split puts them.
    const text = "🔥👩🏽‍🚒".repeat(100);
    const tree = section("$title: T\n", null, [section(null, text)]);

    const chunks = chunksOf(tree, 64);
    const bodies = chunks.map((chunk) =>
      chunk.text.slice("$title: T\n".length),
    );

    expect(chunks.length).toBeGreaterThan(1);
    expect(bodies.join("")).toBe(text);
    expect(bodies.some((body) => body.includes("�"))).toBe(false);
  });

  test("a heading over an eighth of the chunk is cut and the rest moves to its text", () => {
    const longHeading = `## ${"very ".repeat(100)}long heading\n`;
    const tree = section("$title: T\n", null, [
      section(longHeading, "Body.\n"),
    ]);

    const [chunk] = chunksOf(tree, 512);
    const [, headingLine, ...rest] = chunk.text.split("\n");

    expect(headingLine.endsWith("...")).toBe(true);
    expect(tokenizer.encode(headingLine.slice(0, -3)).length).toBe(64);
    expect(rest.join("\n")).toStartWith("...");
    expect(rest.join("\n")).toContain("long heading\nBody.\n");
  });

  test("headings filling half the chunk are rejected", () => {
    // Five levels of headings, each about 60 tokens, under the 64-token cap:
    // together over half of 512.
    const nested = ["a", "b", "c", "d", "e"].reduceRight(
      (inner, letter) =>
        section(`# ${`${letter} `.repeat(60)}\n`, null, [inner]),
      section(null, "Text.\n"),
    );
    const tree = section("$title: T\n", null, [nested]);

    const result = splitDocument({ tree, tokenizer, maxTokens: 512 });

    expect(result.kind).toBe("headings-too-long");
  });
});
