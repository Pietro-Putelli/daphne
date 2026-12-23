import { afterAll, beforeAll, expect, test } from "bun:test";
import {
  answerQuestion,
  createConversation,
  loadCitedAnswers,
  type Conversation,
} from "@/server/answers";
import {
  deleteDocument,
  upsertDocument,
  type DataSource,
  type DocumentRevision,
} from "@/server/documents";
import { qdrantUrl, tikaUrl } from "@/server/env";
import type { LlmTurnRequest } from "@/server/llm";
import { documentInput } from "../../support/documents";
import { installFakeBucket } from "../../support/fake-bucket";
import {
  answerTurn,
  fakeModel,
  toolTurn,
  type ScriptedTurn,
} from "../../support/fake-model";
import { fakeOpenAi } from "../../support/fake-openai";
import {
  createScratchDataSource,
  removeScratchDataSource,
} from "../../support/scratch";

// What an answer's citations point to, and what a follow-up question sends
// again, over the real Postgres and Qdrant with a scripted model. The model
// cites the refs it finds in its tool results, as a real one does. Expected
// values come from docs/agentic-rag.md and the documents written here.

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

async function scratchDataSource(): Promise<DataSource> {
  const dataSource = await createScratchDataSource("ops");
  created.push(dataSource);

  return dataSource;
}

async function write(
  dataSource: DataSource,
  documentId: string,
  paragraph: string,
): Promise<DocumentRevision> {
  const result = await upsertDocument({
    dataSource,
    document: documentInput(documentId, { paragraphs: [paragraph] }),
  });
  if (!("revision" in result)) throw new Error(result.kind);

  return result.revision;
}

async function ask(
  conversation: Conversation,
  question: string,
  ...turns: ScriptedTurn[]
) {
  model.takeRequests();
  model.script(...turns);
  const outcome = await answerQuestion({ conversation, question });

  return { outcome, requests: model.takeRequests() };
}

/** The ref on the block of document `id` in the last tool results. */
function refOf(id: string, request: LlmTurnRequest): string {
  const last = request.messages.at(-1);
  const outputs = last?.role === "tool_results" ? last.results : [];

  for (const { output } of outputs) {
    for (const [, ref, blockId] of output.matchAll(
      /<document ref="([a-z0-9]{3})" id="([^"]*)"/g,
    )) {
      if (blockId === id) return ref;
    }
  }
  throw new Error(`The model was shown no block of ${id}.`);
}

test("a citation keeps the text the model read after the document changes or goes", async () => {
  const ops = await scratchDataSource();
  const id = `${ops.name}/failover.md`;
  const readAndCite: ScriptedTurn[] = [
    toolTurn({ name: "read_document", input: { id } }),
    (request) => answerTurn(`Done :cite[${refOf(id, request)}].`),
  ];
  const conversation = await createConversation([ops.id]);

  const before = await write(ops, "failover.md", "Promote the Dublin replica.");
  await ask(conversation, "Which replica?", ...readAndCite);

  const after = await write(ops, "failover.md", "Promote the Paris replica.");
  await ask(conversation, "And now?", ...readAndCite);

  await deleteDocument({ dataSource: ops, documentId: "failover.md" });

  // Each answer keeps the revision it read. The second one shows that the
  // rewrite did reach readers, so the first could have picked it up.
  const [first, second] = await loadCitedAnswers(conversation.id);
  expect(first.citations).toEqual([
    {
      ref: expect.any(String),
      source: { id, title: "Notes", revisionId: before.id },
      text: expect.stringContaining("Promote the Dublin replica."),
    },
  ]);
  expect(second.citations).toEqual([
    {
      ref: expect.any(String),
      source: { id, title: "Notes", revisionId: after.id },
      text: expect.stringContaining("Promote the Paris replica."),
    },
  ]);
});

test("a citation has a source only if the model could have seen it", async () => {
  const ops = await scratchDataSource();
  await write(ops, "failover.md", "The failover drill runs in May.");
  await write(ops, "backups.md", "The backups drill runs in June.");
  const failover = `${ops.name}/failover.md`;
  const backups = `${ops.name}/backups.md`;
  const conversation = await createConversation([ops.id]);

  // An answer that succeeds, after one search that shows both documents.
  const searched = await ask(
    conversation,
    "When do the drills run?",
    toolTurn({
      name: "semantic_search",
      input: { query: "When does the drill run?" },
    }),
    answerTurn("In May and June."),
  );
  const failoverRef = refOf(failover, searched.requests[1]);
  const backupsRef = refOf(backups, searched.requests[1]);

  // An answer that fails, after reading a document under a new ref.
  const refused = await ask(
    conversation,
    "Read it again.",
    toolTurn({ name: "read_document", input: { id: failover } }),
    { ...answerTurn(""), stop: "refused" },
  );
  const failedRef = refOf(failover, refused.requests[1]);
  expect(refused.outcome.kind).toBe("failed");

  const { outcome } = await ask(
    conversation,
    "Sum up.",
    answerTurn(
      `June :cite[${backupsRef},${failoverRef}]. May :cite[${failedRef}]. July :cite[aaa].`,
    ),
  );

  if (outcome.kind !== "answered") throw new Error(outcome.kind);
  const cited = outcome.citations.map(({ ref, source }) => [
    ref,
    source?.id ?? null,
  ]);
  expect(cited).toEqual([
    [backupsRef, backups],
    [failoverRef, failover],
    [failedRef, null],
    ["aaa", null],
  ]);
});

test("a follow-up sends earlier answers again unchanged, without the failed ones", async () => {
  const ops = await scratchDataSource();
  await write(ops, "failover.md", "The failover drill runs in May.");
  const conversation = await createConversation([ops.id]);
  const search = toolTurn({
    name: "semantic_search",
    input: { query: "When does the drill run?" },
  });

  const answered = await ask(
    conversation,
    "When is the drill?",
    search,
    answerTurn("In May."),
  );
  const refused = await ask(
    conversation,
    "Who runs the zanzibar drill?",
    toolTurn({ name: "list_folder", input: {} }),
    { ...answerTurn("The zanzibar team"), stop: "refused" },
  );
  expect(refused.outcome.kind).toBe("failed");

  const followUp = await ask(
    conversation,
    "How long does it take?",
    answerTurn("The documents don't say."),
  );

  // Everything the first answer's last call was sent, tool results included,
  // then that answer, then the new question: nothing of the failed one.
  expect(followUp.requests[0].messages).toEqual([
    ...answered.requests[1].messages,
    { role: "assistant", parts: [{ type: "text", text: "In May." }] },
    { role: "user", text: expect.stringContaining("How long does it take?") },
  ]);
  expect(JSON.stringify(followUp.requests[0].messages)).toContain(
    "The failover drill runs in May.",
  );
});
