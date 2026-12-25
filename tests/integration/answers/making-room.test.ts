import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  setSystemTime,
  spyOn,
  test,
} from "bun:test";
import {
  answerQuestion,
  createConversation,
  type AnswerEvent,
  type Conversation,
} from "@/server/answers";
import {
  deleteDocument,
  upsertDocument,
  type DataSource,
} from "@/server/documents";
import { qdrantUrl, tikaUrl } from "@/server/env";
import type { SupportedModel } from "@/server/knobs";
import {
  LlmError,
  type LlmErrorKind,
  type LlmMessage,
  type LlmToolResult,
  type LlmTurn,
  type LlmTurnRequest,
} from "@/server/llm";
import { documentInput } from "../../support/documents";
import { installFakeBucket } from "../../support/fake-bucket";
import {
  answerTurn,
  fakeModel,
  toolTurn,
  type ScriptedTurn,
} from "../../support/fake-model";
import { fakeOpenAi } from "../../support/fake-openai";
import { setContextBudget } from "../../support/knobs";
import {
  createScratchDataSource,
  removeScratchDataSource,
} from "../../support/scratch";

// What a long conversation sends to the model, and what it leaves out to make
// room, over the real Postgres and Qdrant with a scripted model. Expected
// values come from docs/context-management.md and docs/agentic-rag.md.
//
// Every test starts a conversation of its own, with a budget of 20,000 tokens.
// A request without results is about 1,700 and each read adds about 1,700. So
// a new question makes room after 7 reads (2/3 of the budget), a running
// answer after 10, a clear must free 2 reads, and 2 reads are kept.

installFakeBucket();

const smallModel: SupportedModel = "openai:gpt-6.2-sol";

let openAi: ReturnType<typeof fakeOpenAi>;
let model: ReturnType<typeof fakeModel>;
let restoreBudget: () => void;
let logged: ReturnType<typeof spyOn>;
let ops: DataSource;
/** The id of the document that `reads` reads. */
let gauges: string;

beforeAll(async () => {
  openAi = fakeOpenAi({
    realOrigins: [
      qdrantUrl(process.env.QDRANT_URL),
      tikaUrl(process.env.TIKA_URL),
    ],
  });
  model = fakeModel();
  restoreBudget = setContextBudget(smallModel, 20_000);
  logged = spyOn(console, "error").mockImplementation(() => {});

  ops = await createScratchDataSource("ops");
  gauges = `${ops.name}/gauges.md`;
  await write(
    "gauges.md",
    ...Array.from(
      { length: 400 },
      (_, i) => `Line ${i + 1}: check the gauge, then write its value down.`,
    ),
  );
  await write("valves.md", "Open a valve: check the gauge first.");
});

beforeEach(() => {
  model.takeRequests();
});

afterAll(async () => {
  logged.mockRestore();
  restoreBudget();
  model.restore();
  openAi.restore();
  if (ops) await removeScratchDataSource(ops.name);
});

async function write(documentId: string, ...paragraphs: string[]) {
  await upsertDocument({
    dataSource: ops,
    document: documentInput(documentId, { paragraphs }),
  });
}

/** Calls `read_document` for a document of `ops`. */
function read(documentId: string) {
  return { name: "read_document", input: { id: `${ops.name}/${documentId}` } };
}

/** A turn that reads the start of gauges.md `count` times at once. */
function reads(count: number): LlmTurn {
  return toolTurn(...Array.from({ length: count }, () => read("gauges.md")));
}

/** `turn` after thinking that holds `text` and takes `tokens`. */
function thinking(text: string, tokens: number, turn: LlmTurn): LlmTurn {
  const thought = {
    type: "provider" as const,
    provider: "openai",
    data: { type: "reasoning", text },
  };
  return {
    ...turn,
    parts: [thought, ...turn.parts],
    usage: { ...turn.usage, outputTokens: tokens },
  };
}

/** A turn the provider rejects. */
function rejected(kind: LlmErrorKind): ScriptedTurn {
  return () => {
    throw new LlmError(kind, `rejected: ${kind}`);
  };
}

const start = () => createConversation([ops.id]);

/**
 * Asks with `turns` as the script. `requests` is what the model was sent, and
 * `changes` how room was made meanwhile, as the terminal shows it.
 */
async function ask(
  conversation: Conversation,
  question: string,
  ...turns: ScriptedTurn[]
) {
  const changes: string[] = [];
  model.script(...turns);
  const outcome = await answerQuestion({
    conversation,
    question,
    model: smallModel,
    onEvent: (event: AnswerEvent) => {
      if (event.type === "context") changes.push(event.change);
    },
  });

  return { outcome, requests: model.takeRequests(), changes };
}

/**
 * Q-ONE with one read, which its answer cites, and Q-TWO with 7 in one step.
 * The next question starts too big, and a clear could free only one read.
 * Returns the ref that A-ONE cites.
 */
async function askTwoQuestions(conversation: Conversation): Promise<string> {
  let ref = "";
  await ask(conversation, "Q-ONE", reads(1), (request) => {
    ref = refIn(resultsIn(request)[0][0]);
    return answerTurn(`A-ONE :cite[${ref}]`);
  });
  await ask(conversation, "Q-TWO", reads(7), answerTurn("A-TWO"));

  return ref;
}

/** The results of each step the request holds, oldest first. */
function resultsIn(request: LlmTurnRequest): LlmToolResult[][] {
  return request.messages.flatMap((message) =>
    message.role === "tool_results" ? [message.results] : [],
  );
}

/** For each step, how many of its results still show document text. */
function shownIn(request: LlmTurnRequest): number[] {
  return resultsIn(request).map(
    (results) =>
      results.filter(({ output }) => output.includes("check the gauge")).length,
  );
}

function withoutResults(messages: LlmMessage[]): LlmMessage[] {
  return messages.filter(({ role }) => role !== "tool_results");
}

function textOf(request: LlmTurnRequest): string {
  return JSON.stringify(request.messages);
}

/** Expects `later` to repeat every message of `earlier`, then go on. */
function expectRepeated(earlier: LlmTurnRequest, later: LlmTurnRequest) {
  const { length } = earlier.messages;
  expect(later.messages.length).toBeGreaterThan(length);
  expect(later.messages.slice(0, length)).toEqual(earlier.messages);
}

type Output = { output: string };

/** The ref, id and title of each document block. */
function blocksIn({ output }: Output) {
  const openTag = /<document ref="([^"]*)" id="([^"]*)" title="([^"]*)"/g;
  return [...output.matchAll(openTag)].map(([, ref, id, title]) => ({
    ref,
    id,
    title,
  }));
}

function refIn(result: Output): string {
  const [first] = blocksIn(result);
  if (first === undefined) throw new Error(`No block in: ${result.output}`);

  return first.ref;
}

/** What follows the last document block: where the model can read on. */
function footerOf({ output }: Output): string {
  const closeTag = "</document>";
  return output.slice(output.lastIndexOf(closeTag) + closeTag.length).trim();
}

/** A document block up to its closing tag, without the footer after it. */
function blockOf({ output }: Output): string {
  return output.slice(0, output.lastIndexOf("</document>"));
}

describe("clearing old results", () => {
  test("a question that starts too big gets notes in place of old results, with every ref in them", async () => {
    const conversation = await start();
    const search = {
      name: "semantic_search",
      input: { query: "When do I check the gauge?" },
    };
    const first = await ask(
      conversation,
      "Q-ONE",
      toolTurn(search, ...Array.from({ length: 4 }, () => read("gauges.md"))),
      reads(1),
      reads(1),
      answerTurn("A-ONE"),
    );
    const { requests, changes } = await ask(
      conversation,
      "Q-TWO",
      answerTurn("A-TWO"),
    );

    const before = resultsIn(first.requests[3]);
    const after = resultsIn(requests[0]);
    expect(changes).toEqual(["cleared"]);
    // The newest results that fit in the kept share stay, not only a step's.
    expect(shownIn(requests[0])).toEqual([0, 1, 1]);
    expect(after.slice(1)).toEqual(before.slice(1));

    expect(blocksIn(before[0][0])).toHaveLength(2);
    for (const [i, { output }] of after[0].entries()) {
      for (const { ref, id, title } of blocksIn(before[0][i])) {
        expect(output).toContain(`${ref} | ${id} | ${title}`);
      }
      expect(output).toEndWith(footerOf(before[0][i]));
    }

    // Everything but the results is as it was.
    expect(withoutResults(requests[0].messages)).toEqual([
      ...withoutResults(first.requests[3].messages),
      { role: "assistant", parts: [{ type: "text", text: "A-ONE" }] },
      { role: "user", text: expect.stringContaining("Q-TWO") },
    ]);
  });

  test("after a clear, every later request repeats it exactly, without the thinking from before it", async () => {
    const conversation = await start();
    await ask(
      conversation,
      "Q-ONE",
      thinking("T-OLD", 10, reads(5)),
      thinking("T-OLD", 10, reads(3)),
      // So long that Q-TWO has room only once it is no longer counted.
      thinking("T-OLD", 9_000, answerTurn("A-ONE")),
    );
    const second = await ask(
      conversation,
      "Q-TWO",
      thinking("T-NEW-1", 10, reads(1)),
      thinking("T-NEW-2", 10, answerTurn("A-TWO")),
    );
    // Two days later: a question keeps the day it was asked.
    setSystemTime(new Date(Date.now() + 2 * 24 * 60 * 60 * 1_000));
    const third = await ask(
      conversation,
      "Q-THREE",
      answerTurn("A-THREE"),
    ).finally(() => setSystemTime());

    const [cleared, next] = second.requests;
    const [later] = third.requests;
    expect(shownIn(cleared)).toEqual([0, 3]);
    expect(textOf(cleared)).not.toContain("T-OLD");

    expectRepeated(cleared, next);
    expectRepeated(next, later);
    expect(textOf(later)).toContain("T-NEW-1");
    expect(textOf(later)).toContain("T-NEW-2");
  });

  test("a running answer over the budget loses its older results, and can reopen them", async () => {
    let ref = "";
    const { outcome, requests, changes } = await ask(
      await start(),
      "Q-ONE",
      thinking("T-OLD", 10, reads(8)),
      (request) => {
        ref = refIn(resultsIn(request)[0][0]);
        return reads(6);
      },
      () => toolTurn({ name: "open_ref", input: { ref, find: "line 3:" } }),
      answerTurn("A-ONE"),
    );

    // 8 reads are over the limit of a new question, not over the budget.
    expect(shownIn(requests[1])).toEqual([8]);
    expect(shownIn(requests[2])).toEqual([0, 6]);
    expect(textOf(requests[2])).not.toContain("T-OLD");
    expect(changes).toEqual(["cleared"]);

    expect(resultsIn(requests[3]).at(-1)).toEqual([
      expect.objectContaining({
        isError: false,
        output: expect.stringContaining("Line 3: check the gauge"),
      }),
    ]);
    expect(outcome).toMatchObject({ kind: "answered", answer: "A-ONE" });
  });

  test.each([
    ["has nothing old to clear", [12], () => [reads(12)]],
    ["would free too little", [1, 10], () => [reads(1), reads(10)]],
    ["would still be too big", [3, 12], () => [reads(3), reads(12)]],
    [
      "is full of its own thinking",
      [1],
      () => [thinking("T", 17_000, reads(1))],
    ],
  ])(
    "a running answer that %s must answer now, and the next question can search again",
    async (_, shown, steps) => {
      const conversation = await start();
      const turns = steps();
      const { outcome, requests } = await ask(
        conversation,
        "Q-ONE",
        ...turns,
        answerTurn("A-ONE"),
      );

      const forced = requests[turns.length];
      expect(requests.map(({ toolChoice }) => toolChoice)).toEqual([
        ...turns.map(() => "auto" as const),
        "none",
      ]);
      expect(forced.tools).toEqual(requests[0].tools);
      expect(forced.messages.at(-1)?.role).toBe("system_note");
      expect(shownIn(forced)).toEqual(shown);
      expect(outcome).toMatchObject({ kind: "answered", answer: "A-ONE" });

      // It starts too big and no room can be made, but it is a new question.
      const next = await ask(conversation, "Q-TWO", answerTurn("A-TWO"));
      expect(next.requests[0].toolChoice).toBe("auto");
      expectRepeated(forced, next.requests[0]);
    },
  );
});

describe("summarizing the oldest questions", () => {
  test("a summary replaces the oldest question, and the ones that fit stay word for word", async () => {
    const conversation = await start();
    // Long turns and one read, so a clear can free nothing. Q-TWO and Q-THREE
    // fit in the kept share together.
    let ref = "";
    await ask(conversation, "Q-ONE", reads(1), (request) => {
      ref = refIn(resultsIn(request)[0][0]);
      return thinking("T", 8_000, answerTurn(`A-ONE :cite[${ref}]`));
    });
    await ask(conversation, "Q-TWO", thinking("T", 1_000, answerTurn("A-TWO")));
    await ask(
      conversation,
      "Q-THREE",
      thinking("T", 1_500, answerTurn("A-THREE")),
    );
    const { outcome, requests, changes } = await ask(
      conversation,
      "Q-FOUR",
      answerTurn(`SUMMARY-1 :cite[${ref}]`),
      answerTurn("A-FOUR"),
    );

    const [summaryCall, answerCall] = requests;
    expect(changes).toEqual(["summarizing", "summarized"]);
    expect(textOf(summaryCall)).toContain("Q-ONE");
    expect(textOf(summaryCall)).toContain(`A-ONE :cite[${ref}]`);
    expect(textOf(summaryCall)).not.toContain("Q-TWO");

    expect(answerCall.messages).toEqual([
      {
        role: "user",
        text: expect.stringMatching(/SUMMARY-1[\s\S]*Q-TWO$/),
      },
      { role: "assistant", parts: [{ type: "text", text: "A-TWO" }] },
      { role: "user", text: expect.stringMatching(/Q-THREE$/) },
      { role: "assistant", parts: [{ type: "text", text: "A-THREE" }] },
      { role: "user", text: expect.stringMatching(/Q-FOUR$/) },
    ]);
    expect(textOf(answerCall)).toContain(`${ref} | ${gauges} | Notes`);
    expect(textOf(answerCall)).not.toContain("Q-ONE");
    expect(outcome).toMatchObject({ kind: "answered", answer: "A-FOUR" });
  });

  test("a later summary takes in the earlier one", async () => {
    const conversation = await start();
    await askTwoQuestions(conversation);
    await ask(
      conversation,
      "Q-THREE",
      answerTurn("SUMMARY-1"),
      answerTurn("A-THREE"),
    );
    const { requests } = await ask(
      conversation,
      "Q-FOUR",
      answerTurn("SUMMARY-2"),
      answerTurn("A-FOUR"),
    );

    const [summaryCall, answerCall] = requests;
    for (const text of ["SUMMARY-1", "Q-TWO", "A-TWO"]) {
      expect(textOf(summaryCall)).toContain(text);
      expect(textOf(answerCall)).not.toContain(text);
    }
    expect(textOf(answerCall)).toContain("SUMMARY-2");
    expect(textOf(answerCall)).toContain("A-THREE");
  });

  test.each([
    ["cut off", { ...answerTurn("HALF"), stop: "max_tokens" as const }],
    ["refused", { ...answerTurn("HALF"), stop: "refused" as const }],
    ["empty", answerTurn(" ")],
    ["rejected", rejected("unavailable")],
  ])(
    "a summary that is %s replaces nothing, and the next question tries again",
    async (_, badSummary) => {
      const conversation = await start();
      await askTwoQuestions(conversation);
      const third = await ask(
        conversation,
        "Q-THREE",
        badSummary,
        answerTurn("A-THREE"),
      );
      const fourth = await ask(
        conversation,
        "Q-FOUR",
        answerTurn("SUMMARY-1"),
        answerTurn("A-FOUR"),
      );

      expect(third.outcome).toMatchObject({ answer: "A-THREE" });
      expect(textOf(third.requests[1])).toContain("A-ONE");
      expect(textOf(third.requests[1])).not.toContain("HALF");

      expect(textOf(fourth.requests[0])).toContain("A-ONE");
      expect(textOf(fourth.requests[1])).toContain("SUMMARY-1");
    },
  );

  test("a passage behind a summary comes back as the model first read it, and can be cited", async () => {
    const id = `${ops.name}/drill.md`;
    const conversation = await start();

    await write("drill.md", "The drill runs in May.");
    let firstRead = { output: "" };
    await ask(conversation, "Q-ONE", toolTurn(read("drill.md")), (request) => {
      firstRead = resultsIn(request)[0][0];
      return answerTurn("A-ONE");
    });
    await ask(conversation, "Q-TWO", reads(8), answerTurn("A-TWO"));
    await write("drill.md", "The drill runs in June.");
    await deleteDocument({ dataSource: ops, documentId: "drill.md" });

    const ref = refIn(firstRead);
    const { outcome, requests } = await ask(
      conversation,
      "Q-THREE",
      answerTurn(`SUMMARY-1 :cite[${ref}]`),
      toolTurn({ name: "open_ref", input: { ref } }),
      answerTurn(`A-THREE :cite[${ref}]`),
    );

    // The model learns which ref to open from the summary's list of passages.
    expect(textOf(requests[1])).not.toContain("Q-ONE");
    expect(textOf(requests[1])).toContain(`${ref} | ${id} | Notes`);
    const [reopened] = resultsIn(requests[2]).at(-1) ?? [];
    expect(reopened.isError).toBe(false);
    expect(blockOf(reopened)).toBe(blockOf(firstRead));
    expect(blockOf(reopened)).toContain("The drill runs in May.");
    expect(outcome).toMatchObject({
      kind: "answered",
      citations: [{ ref, source: { id } }],
    });
  });

  test("a summary keeps earlier clears, and a clear keeps the summary", async () => {
    const conversation = await start();
    await ask(conversation, "Q-ONE", reads(1), answerTurn("A-ONE"));
    // The second step of Q-TWO clears its first one.
    await ask(conversation, "Q-TWO", reads(8), reads(7), answerTurn("A-TWO"));
    const { requests, changes } = await ask(
      conversation,
      "Q-THREE",
      answerTurn("SUMMARY-1"),
      reads(6),
      answerTurn("A-THREE"),
    );

    const [, summarized, cleared] = requests;
    expect(changes).toEqual(["summarizing", "summarized", "cleared"]);
    expect(shownIn(summarized)).toEqual([0, 7]);
    expect(shownIn(cleared)).toEqual([0, 0, 6]);
    expect(cleared.messages[0]).toEqual(summarized.messages[0]);
    expect(textOf(cleared)).toContain("SUMMARY-1");
    expect(textOf(cleared)).not.toContain("Q-ONE");
  });
});

test("a conversation never gets another one's summary or passages", async () => {
  await write("bands.md", "The zanzibar band pays 90 shells.");
  const other = await start();
  let otherRefs: string[] = [];
  await ask(
    other,
    "Q-OTHER",
    toolTurn(...Array.from({ length: 10 }, () => read("bands.md"))),
    (request) => {
      otherRefs = resultsIn(request)[0].map(refIn);
      return answerTurn("A-OTHER");
    },
  );

  // Refs start over in each conversation: `ref` is in both, and the last of
  // those 10 only in the other one.
  const mine = await start();
  const ref = await askTwoQuestions(mine);
  const foreignRef = otherRefs[9];
  expect(otherRefs[0]).toBe(ref);

  // Now the other one makes room, so its edit is the newest of all.
  await ask(other, "Q-OTHER", reads(8), answerTurn("A-OTHER"));
  const { changes } = await ask(
    other,
    "Q-OTHER",
    answerTurn(`SUMMARY-OTHER :cite[${ref}]`),
    answerTurn("A-OTHER"),
  );
  expect(changes).toEqual(["summarizing", "summarized"]);

  const { requests } = await ask(
    mine,
    "Q-THREE",
    answerTurn(`SUMMARY-MINE :cite[${ref}]`),
    toolTurn(
      { name: "open_ref", input: { ref } },
      { name: "open_ref", input: { ref: foreignRef } },
    ),
    answerTurn("A-THREE"),
  );

  const [summaryCall, , last] = requests;
  expect(textOf(summaryCall)).toContain("A-ONE");
  expect(textOf(last)).toContain("SUMMARY-MINE");
  const [own, foreign] = resultsIn(last).at(-1) ?? [];
  expect(own.output).toContain("Line 1: check the gauge");
  expect(foreign).toMatchObject({
    isError: true,
    output: `No ref "${foreignRef}" in this conversation.`,
  });
  for (const request of requests) {
    expect(textOf(request)).not.toMatch(/OTHER|bands\.md|shells/);
  }
});

describe("a request the provider rejects as too long", () => {
  const tooLong = rejected("context_too_long");

  test("is sent once more, without the earlier answers", async () => {
    const conversation = await start();
    await ask(conversation, "Q-ONE", answerTurn("A-ONE"));
    const { outcome, requests } = await ask(
      conversation,
      "Q-TWO",
      tooLong,
      answerTurn("A-TWO"),
    );

    expect(requests).toHaveLength(2);
    expect(textOf(requests[1])).toContain("Q-ONE");
    expect(textOf(requests[1])).not.toContain("A-ONE");
    expect(outcome).toMatchObject({ kind: "answered", answer: "A-TWO" });
  });

  test("twice fails only that answer, and the next question works", async () => {
    const conversation = await start();
    const first = await ask(
      conversation,
      "Q-ONE",
      reads(1),
      reads(1),
      tooLong,
      tooLong,
      answerTurn("Reached only by a third call."),
    );
    const second = await ask(
      conversation,
      "Q-TWO",
      reads(1),
      answerTurn("A-TWO"),
    );

    expect(first.requests).toHaveLength(4);
    expect(first.outcome.kind).toBe("failed");
    expect(second.outcome).toMatchObject({ kind: "answered", answer: "A-TWO" });
  });
});
