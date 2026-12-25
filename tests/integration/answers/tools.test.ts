import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import {
  answerQuestion,
  createConversation,
  type Conversation,
} from "@/server/answers";
import { upsertDocument, type DataSource } from "@/server/documents";
import { qdrantUrl, tikaUrl } from "@/server/env";
import type { LlmToolResult } from "@/server/llm";
import { documentInput } from "../../support/documents";
import { installFakeBucket } from "../../support/fake-bucket";
import {
  answerTurn,
  fakeModel,
  toolTurn,
  type ScriptedCall,
} from "../../support/fake-model";
import { fakeOpenAi } from "../../support/fake-openai";
import {
  createScratchDataSource,
  removeScratchDataSource,
} from "../../support/scratch";

// What the model can read through its tools. Each test asks real questions
// with answerQuestion, over the real Postgres and Qdrant: the scripted model
// calls the tools, and the test checks the results the model gets back.
// Expected values come from docs/agentic-rag.md and the documents written
// here.

installFakeBucket();

let openAi: ReturnType<typeof fakeOpenAi>;
let model: ReturnType<typeof fakeModel>;

const created: DataSource[] = [];

beforeAll(() => {
  openAi = fakeOpenAi({
    realOrigins: [
      qdrantUrl(process.env.QDRANT_URL),
      tikaUrl(process.env.TIKA_URL),
    ],
  });
  model = fakeModel();
});

afterAll(async () => {
  model.restore();
  openAi.restore();
  for (const dataSource of created) {
    await removeScratchDataSource(dataSource.name);
  }
});

async function scratchDataSource(suffix: string): Promise<DataSource> {
  const dataSource = await createScratchDataSource(suffix);
  created.push(dataSource);

  return dataSource;
}

async function write(
  dataSource: DataSource,
  ...documents: Parameters<typeof documentInput>[]
) {
  for (const [documentId, fields] of documents) {
    const result = await upsertDocument({
      dataSource,
      document: documentInput(documentId, fields),
    });
    if (result.kind !== "created") throw new Error(result.kind);
  }
}

/**
 * Asks a question whose answer makes these tool calls in one step, and
 * returns the results the model was sent, in the order of the calls.
 */
async function toolResults(
  conversation: Conversation,
  ...calls: ScriptedCall[]
): Promise<LlmToolResult[]> {
  model.takeRequests();
  model.script(toolTurn(...calls), answerTurn("Done."));

  const outcome = await answerQuestion({ conversation, question: "Look." });
  expect(outcome.kind).toBe("answered");

  const lastMessage = model.takeRequests().at(-1)?.messages.at(-1);
  if (lastMessage?.role !== "tool_results") {
    throw new Error("The model's last request doesn't end in tool results.");
  }
  return lastMessage.results;
}

/** The document text a `read_document` result shows, without tag or footer. */
function shownText(output: string): string {
  const block = /^<document [^>]*>\n([\s\S]*)\n<\/document>\n\[.*\]$/;
  const text = output.match(block)?.[1];
  if (text === undefined) throw new Error(`Not a document block: ${output}`);

  return text;
}

describe("data sources", () => {
  test("no tool shows anything from a data source outside the conversation", async () => {
    const ops = await scratchDataSource("ops");
    const hr = await scratchDataSource("hr");
    await write(ops, [
      "pager.md",
      { title: "Pager duty", paragraphs: ["The pager rotates on Monday."] },
    ]);
    // "zanzibar" is only in this document's title and text, never in a call
    // that an error could echo.
    await write(hr, [
      "pay/bands.md",
      {
        title: "Zanzibar pay bands",
        paragraphs: ["The zanzibar band pays 90 shells."],
      },
    ]);

    const acrossTheScope = [
      { name: "semantic_search", input: { query: "Which band pays shells?" } },
      { name: "find_documents", input: { title: "pay bands" } },
    ];
    const namingHr = [
      {
        name: "semantic_search",
        input: { query: "Which band pays shells?", under: `${hr.name}/` },
      },
      { name: "find_documents", input: { under: `${hr.name}/` } },
      { name: "list_folder", input: { folder: `${hr.name}/pay/` } },
      { name: "read_document", input: { id: `${hr.name}/pay/bands.md` } },
    ];
    const listDataSources = { name: "list_folder", input: {} };
    const calls = [...acrossTheScope, ...namingHr, listDataSources];

    const opsOnly = await createConversation([ops.id]);
    const hidden = await toolResults(opsOnly, ...calls);

    for (const { output } of hidden) expect(output).not.toMatch(/zanzibar/i);
    expect(hidden.map((result) => result.isError)).toEqual([
      ...[false, false],
      ...[true, true, true, true],
      false,
    ]);
    expect(hidden.at(-1)?.output).toBe(`Folders:\n${ops.name}/`);

    // The same calls find the document once the conversation may read hr, so
    // the scope is what hid it.
    const both = await createConversation([ops.id, hr.id]);
    const visible = await toolResults(both, ...calls);

    for (const { output } of visible.slice(0, -1)) {
      expect(output).toMatch(/zanzibar/i);
    }
    expect(visible.at(-1)?.output).toContain(`${hr.name}/`);
  });

  test("searching inside a document leaves out the same path in another data source", async () => {
    const ops = await scratchDataSource("ops");
    const eng = await scratchDataSource("eng");
    await write(
      ops,
      ["guide.md", { paragraphs: ["Restart the gateway: green lever."] }],
      ["other.md", { paragraphs: ["Restart the gateway: yellow lever."] }],
    );
    await write(eng, [
      "guide.md",
      { paragraphs: ["Restart the gateway: red lever."] },
    ]);
    const conversation = await createConversation([ops.id, eng.id]);
    const query = "Which lever restarts the gateway?";

    const [everywhere, insideOpsGuide] = await toolResults(
      conversation,
      { name: "semantic_search", input: { query } },
      {
        name: "semantic_search",
        input: { query, under: `${ops.name}/guide.md` },
      },
    );

    // All three match the query, so only `under` can leave two of them out.
    for (const lever of ["green", "yellow", "red"]) {
      expect(everywhere.output).toContain(`${lever} lever`);
    }
    expect(insideOpsGuide.output).toContain("green lever");
    expect(insideOpsGuide.output).not.toContain("yellow lever");
    expect(insideOpsGuide.output).not.toContain("red lever");
  });
});

test("the searches of one step share 16 chunks, rounded up", async () => {
  const ops = await scratchDataSource("ops");
  // One chunk each, and more of them than any search may return.
  for (let i = 1; i <= 20; i++) {
    await write(ops, [`drill-${i}.md`, { paragraphs: [`Drill number ${i}.`] }]);
  }
  const conversation = await createConversation([ops.id]);
  const search = { name: "semantic_search", input: { query: "Which drill?" } };
  const chunksIn = (result: LlmToolResult) =>
    result.output.split("<document ").length - 1;

  const alone = await toolResults(conversation, search);
  expect(alone.map(chunksIn)).toEqual([16]);

  // The other tools take no share: 16 / 3, not 16 / 4.
  const [, ...together] = await toolResults(
    conversation,
    { name: "list_folder", input: {} },
    search,
    search,
    search,
  );
  expect(together.map(chunksIn)).toEqual([6, 6, 6]);
});

describe("read_document", () => {
  // About 24,000 characters, so three or more slices of at most 8,000.
  const lines = Array.from(
    { length: 400 },
    (_, i) => `Line ${i + 1}: check the gauge, then write its value down.`,
  );

  async function longDocument(): Promise<{
    conversation: Conversation;
    id: string;
  }> {
    const ops = await scratchDataSource("ops");
    await write(ops, ["long.md", { paragraphs: lines }]);

    const conversation = await createConversation([ops.id]);
    return { conversation, id: `${ops.name}/long.md` };
  }

  test("following each slice's offset reads every line once, in order", async () => {
    const { conversation, id } = await longDocument();

    const slices: string[] = [];
    let offset: number | undefined = 0;
    // Bounded, so an offset that doesn't move on fails instead of hanging.
    while (offset !== undefined && slices.length < 10) {
      const [{ output }] = await toolResults(conversation, {
        name: "read_document",
        input: { id, offset },
      });
      expect(output.length).toBeLessThanOrEqual(8_000);
      slices.push(shownText(output));

      const next = output.match(/Continue with offset (\d+)\.\]$/)?.[1];
      offset = next === undefined ? undefined : Number(next);
    }

    expect(slices.length).toBeGreaterThan(2);
    // The text starts with a title line of its own, before the paragraphs.
    const [, ...linesRead] = slices.join("\n").split("\n");
    expect(linesRead).toEqual(lines);
  });

  test("a grep match's offset reads from the start of that line", async () => {
    const { conversation, id } = await longDocument();

    const [found] = await toolResults(conversation, {
      name: "read_document",
      input: { id, grep: "LINE 250:" },
    });
    const offset = Number(
      found.output.match(/\(offset (\d+)\): Line 250:/)?.[1],
    );

    const [read] = await toolResults(conversation, {
      name: "read_document",
      input: { id, offset },
    });
    expect(shownText(read.output).split("\n")[0]).toBe(
      "Line 250: check the gauge, then write its value down.",
    );
  });
});

describe("open_ref", () => {
  test("find matches words that wrap inside a Markdown quote or at a hard line break", async () => {
    const ops = await scratchDataSource("ops");
    await write(ops, [
      "adr.md",
      {
        paragraphs: [
          "> We accept the most obvious and gravest\n> objection to this design,",
          "and the slower\\\nfailover that comes with it.",
        ],
      },
    ]);
    const conversation = await createConversation([ops.id]);
    const [read] = await toolResults(conversation, {
      name: "read_document",
      input: { id: `${ops.name}/adr.md` },
    });
    const ref = read.output.match(/^<document ref="([a-z0-9]{3})"/)?.[1];

    const [quoted, broken] = await toolResults(
      conversation,
      { name: "open_ref", input: { ref, find: "gravest objection" } },
      { name: "open_ref", input: { ref, find: "slower failover" } },
    );

    expect(quoted.output).toEndWith("[Matches: 1.]");
    expect(broken.output).toEndWith("[Matches: 1.]");
  });
});
