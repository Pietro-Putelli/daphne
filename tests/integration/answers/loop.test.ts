import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  spyOn,
  test,
} from "bun:test";
import {
  answerQuestion,
  createConversation,
  type AnswerEvent,
  type MessageId,
} from "@/server/answers";
import { getDb } from "@/server/db";
import { upsertDocument, type DataSource } from "@/server/documents";
import { qdrantUrl, tikaUrl } from "@/server/env";
import type { LlmTurn } from "@/server/llm";
import { documentInput } from "../../support/documents";
import { installFakeBucket } from "../../support/fake-bucket";
import { answerTurn, fakeModel, toolTurn } from "../../support/fake-model";
import { embeddingFailsMarker, fakeOpenAi } from "../../support/fake-openai";
import {
  createScratchDataSource,
  removeScratchDataSource,
} from "../../support/scratch";

// How answerQuestion runs an answer from the question to its end, over the
// real Postgres and Qdrant, with a scripted model. The tests check what the
// model was sent, the outcome, and the answer's row. Expected values come
// from docs/agentic-rag.md.

installFakeBucket();

let openAi: ReturnType<typeof fakeOpenAi>;
let model: ReturnType<typeof fakeModel>;
let ops: DataSource;

beforeAll(async () => {
  openAi = fakeOpenAi({
    realOrigins: [
      qdrantUrl(process.env.QDRANT_URL),
      tikaUrl(process.env.TIKA_URL),
    ],
  });
  model = fakeModel();

  ops = await createScratchDataSource("ops");
  await upsertDocument({
    dataSource: ops,
    document: documentInput("failover.md", {
      paragraphs: ["Promote the replica with the smallest lag."],
    }),
  });
});

beforeEach(() => {
  model.takeRequests();
});

afterAll(async () => {
  model.restore();
  openAi.restore();
  if (ops) await removeScratchDataSource(ops.name);
});

const question = "Which replica do we promote?";
const search = { name: "semantic_search", input: { query: question } };
const listDataSources = { name: "list_folder", input: {} };

/** Asks `question` in a new conversation over `ops`, answered by `turns`. */
async function ask(
  turns: LlmTurn[],
  options: {
    signal?: AbortSignal;
    onEvent?: (event: AnswerEvent) => void;
  } = {},
) {
  model.script(...turns);
  const conversation = await createConversation([ops.id]);
  const outcome = await answerQuestion({ conversation, question, ...options });
  if (outcome.kind === "invalid") throw new Error(outcome.reason);

  return { outcome, requests: model.takeRequests() };
}

/** The answer's row, as every later reader of the conversation finds it. */
async function savedAnswer(id: MessageId) {
  const [row] = await getDb()`
    SELECT status, content FROM messages WHERE id = ${id}
  `;
  return { status: row.status, content: row.content };
}

test("the model reads what its search found, and its answer is saved", async () => {
  const { outcome, requests } = await ask([
    toolTurn(search),
    answerTurn("The one with the smallest lag."),
  ]);

  expect(requests).toHaveLength(2);
  expect(requests[0].messages).toEqual([
    { role: "user", text: expect.stringContaining(question) },
  ]);
  expect(requests[1].messages.at(-1)).toMatchObject({
    role: "tool_results",
    results: [
      {
        isError: false,
        output: expect.stringContaining(
          "Promote the replica with the smallest lag.",
        ),
      },
    ],
  });

  expect(outcome).toMatchObject({
    kind: "answered",
    answer: "The one with the smallest lag.",
  });
  expect(await savedAnswer(outcome.messageId)).toEqual({
    status: "succeeded",
    content: "The one with the smallest lag.",
  });
});

describe("the step limit", () => {
  const toolSteps = (count: number) =>
    Array.from({ length: count }, () => toolTurn(listDataSources));

  test("after 32 tool steps, a last call without tools gets the answer", async () => {
    const { outcome, requests } = await ask([
      ...toolSteps(32),
      answerTurn("What I found so far."),
    ]);

    expect(requests.map((request) => request.toolChoice)).toEqual([
      ...Array.from({ length: 32 }, () => "auto" as const),
      "none",
    ]);
    // Only the last call ends in a note asking for the answer.
    expect(requests.map(({ messages }) => messages.at(-1)?.role)).toEqual([
      "user",
      ...Array.from({ length: 31 }, () => "tool_results" as const),
      "system_note",
    ]);
    expect(outcome).toMatchObject({
      kind: "answered",
      answer: "What I found so far.",
    });
  });

  test("a tool call in the last step isn't run and fails the answer", async () => {
    let toolsRun = 0;
    // The answer after the 33rd tool call is there to be reached by a loop
    // that goes on too long.
    const { outcome, requests } = await ask(
      [...toolSteps(33), answerTurn("Too late.")],
      {
        onEvent: (event) => {
          if (event.type === "tool") toolsRun++;
        },
      },
    );

    expect(requests).toHaveLength(33);
    expect(toolsRun).toBe(32);
    expect(outcome.kind).toBe("failed");
    expect(await savedAnswer(outcome.messageId)).toEqual({
      status: "failed",
      content: null,
    });
  });
});

test("a tool that breaks gives the model a short error, and the answer goes on", async () => {
  const logged = spyOn(console, "error").mockImplementation(() => {});
  try {
    const { outcome, requests } = await ask([
      toolTurn(
        { name: "semantic_search", input: { query: embeddingFailsMarker } },
        listDataSources,
      ),
      answerTurn("Search is down."),
    ]);

    const results = requests[1].messages.at(-1);
    if (results?.role !== "tool_results") throw new Error("No tool results.");
    expect(results).toMatchObject({
      role: "tool_results",
      results: [
        { isError: true },
        { isError: false, output: `Folders:\n${ops.name}/` },
      ],
    });
    expect(outcome).toMatchObject({
      kind: "answered",
      answer: "Search is down.",
    });

    // The provider's failure is in the log, and nowhere in what the model got.
    const details = /embedding failed|openai|400/i;
    expect(logged.mock.calls.flat().map(String).join(" ")).toMatch(details);
    // Only the message: the ids around it are random, and can hold "400".
    expect(results.results[0].output).not.toMatch(details);
  } finally {
    logged.mockRestore();
  }
});

describe("a turn that didn't end normally fails the answer", () => {
  // An unexpected stop is also logged.
  let logged: ReturnType<typeof spyOn>;
  beforeEach(() => {
    logged = spyOn(console, "error").mockImplementation(() => {});
  });
  afterEach(() => {
    logged.mockRestore();
  });

  test.each(["refused", "max_tokens", "other"] as const)(
    "%s: its partial text isn't saved as the answer",
    async (stop) => {
      const { outcome } = await ask([
        { ...answerTurn("The one with the"), stop },
      ]);

      expect(outcome.kind).toBe("failed");
      expect(await savedAnswer(outcome.messageId)).toEqual({
        status: "failed",
        content: null,
      });
    },
  );
});

test("cancelling while a tool runs lets it finish, then calls the model no more", async () => {
  const controller = new AbortController();
  const events: AnswerEvent["type"][] = [];

  const { outcome, requests } = await ask(
    [toolTurn(search), answerTurn("Reached only if the cancel is missed.")],
    {
      signal: controller.signal,
      onEvent: (event) => {
        events.push(event.type);
        if (event.type === "tool") controller.abort();
      },
    },
  );

  expect(outcome.kind).toBe("cancelled");
  expect(requests).toHaveLength(1);
  expect(events).toEqual(["tool", "tool-result", "done"]);
  expect(await savedAnswer(outcome.messageId)).toEqual({
    status: "cancelled",
    content: null,
  });
});
