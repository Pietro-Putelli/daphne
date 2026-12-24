// Prints how much of the model's context a conversation takes, without asking
// anything:
//
//   bun run context <uid>
//
// First the size of the request the next question would build on, question by
// question; then what each past model call was expected to hold and what the
// provider reported. The budget and the sizes are in the answer model's tokens.
import {
  estimateRequest,
  estimateTokens,
  findConversation,
  loadReplayRows,
  loadStepUsage,
  type ReplayExchange,
  type StepUsage,
} from "@/server/answers";
import { getDb } from "@/server/db";
import { answerModelSpec } from "@/server/env";
import { KNOBS } from "@/server/knobs";
import { llmClientFor, type LlmProvider } from "@/server/llm";

const uid = Bun.argv[2];
if (Bun.argv.length !== 3 || !uid) {
  console.error("Usage: bun run context <uid>");
  process.exit(2);
}

// ANSWER_MODEL can name a model that has no budget yet.
const budgets: Record<string, number | undefined> = KNOBS.contextBudgetTokens;

let model: string;
let provider: LlmProvider;
try {
  model = answerModelSpec(process.env.ANSWER_MODEL);
  provider = llmClientFor(model).provider;
} catch (error) {
  console.error(error instanceof Error ? error.message : error);
  process.exit(1);
}

try {
  const conversation = await findConversation(uid);

  if (!conversation) {
    console.error(`No conversation ${uid}.`);
    process.exitCode = 1;
  } else {
    const exchanges = await loadReplayRows(conversation.id);
    const usage = await loadStepUsage(conversation.id);

    const tokens = estimateRequest(exchanges, provider);
    const nextRequest = `next request about ${count(tokens)} tokens`;
    const budget = budgets[model];

    console.log(
      budget === undefined
        ? `No budget for ${model} · ${nextRequest}\n`
        : `Budget ${count(budget)} · ${nextRequest} (${Math.round((tokens / budget) * 100)}%)\n`,
    );

    printTable(
      ["#", "question", "steps", "results, tokens"],
      exchanges.map(exchangeRow),
    );
    console.log();
    printSteps(usage, exchanges);
  }
} finally {
  await getDb().close();
}

function exchangeRow(exchange: ReplayExchange, index: number): string[] {
  const calls = exchange.steps.flatMap((step) => step.toolCalls);
  const resultTokens = calls.reduce(
    (total, call) => total + estimateTokens(call.output ?? "", provider),
    0,
  );

  return [
    `${index + 1}`,
    shorten(exchange.question),
    `${exchange.steps.length}`,
    count(resultTokens),
  ];
}

function printSteps(usage: StepUsage[], exchanges: ReplayExchange[]) {
  const answerNumbers = new Map(
    exchanges.map((exchange, index) => [exchange.messageId, `${index + 1}`]),
  );

  const rows = usage.map(({ messageId, step, inputTokens, measured }) => [
    answerNumbers.get(messageId) ?? "-",
    `${step}`,
    measured ? count(measured.estimatedInputTokens) : "-",
    count(inputTokens),
    measured ? count(measured.cachedInputTokens) : "-",
  ]);
  printTable(["answer", "step", "estimated", "reported", "cached"], rows);

  if (usage.some(({ messageId }) => !answerNumbers.has(messageId))) {
    console.log("\nAnswer -: did not succeed, so later requests leave it out.");
  }
  if (usage.some(({ measured }) => measured === null)) {
    console.log("\nEstimated -: saved before these were measured.");
  }
}

function printTable(header: string[], rows: string[][]) {
  const lines = [header, ...rows];
  const widths = header.map((_, column) =>
    Math.max(...lines.map((line) => line[column].length)),
  );

  for (const line of lines) {
    const cells = line.map((cell, column) => cell.padEnd(widths[column]));
    console.log(cells.join("  ").trimEnd());
  }
}

function count(tokens: number): string {
  return tokens.toLocaleString("en-US");
}

/** On one line: a question can hold line breaks. */
function shorten(question: string): string {
  const line = question.replace(/\s+/g, " ").trim();
  return line.length > 60 ? `${line.slice(0, 59)}…` : line;
}
