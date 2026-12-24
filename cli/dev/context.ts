// Prints how much of the model's context a conversation takes, without asking
// anything:
//
//   bun run context <uid>
//
// First the size of the request the next question would build on, question by
// question, with old results as that request shows them; then each time old
// results were cleared; then what each past model call was expected to hold
// and what the provider reported. The budget and the sizes are in the answer
// model's tokens.
import {
  contextLimits,
  estimateRequest,
  estimateTokens,
  findConversation,
  loadClears,
  loadContextEdits,
  loadReplayRows,
  loadStepUsage,
  shownResult,
  type ContextClear,
  type ContextEdits,
  type ContextLimits,
  type MessageId,
  type ReplayExchange,
  type ReplayToolCall,
  type StepUsage,
} from "@/server/answers";
import { getDb } from "@/server/db";
import { KNOBS } from "@/server/knobs";
import { llmClientFor, type LlmProvider } from "@/server/llm";

const uid = Bun.argv[2];
if (Bun.argv.length !== 3 || !uid) {
  console.error("Usage: bun run context <uid>");
  process.exit(2);
}

let provider: LlmProvider;
try {
  provider = llmClientFor(KNOBS.answerModel).provider;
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
    const edits = await loadContextEdits(conversation.id);
    const clears = await loadClears(conversation.id);
    const usage = await loadStepUsage(conversation.id);

    const tokens = estimateRequest(exchanges, { edits, provider });
    printSummary(tokens, contextLimits(KNOBS.answerModel));

    printTable(
      ["#", "question", "steps", "results, tokens", "shown as"],
      exchanges.map((exchange, index) => exchangeRow(exchange, index, edits)),
    );
    console.log();
    if (clears.length > 0) {
      printClears(clears, exchanges);
      console.log();
    }
    printSteps(usage, exchanges);
  }
} finally {
  await getDb().close();
}

function printSummary(tokens: number, limits: ContextLimits) {
  const nextRequest = `next request about ${count(tokens)} tokens`;
  const percent = Math.round((tokens / limits.budget) * 100);
  console.log(
    `Budget ${count(limits.budget)}, clears above ${count(limits.clearAbove)} · ${nextRequest} (${percent}%)\n`,
  );
}

function exchangeRow(
  exchange: ReplayExchange,
  index: number,
  edits: ContextEdits,
): string[] {
  const calls = exchange.steps.flatMap((step) => step.toolCalls);
  const resultTokens = calls.reduce(
    (total, call) => total + estimateTokens(shownResult(call, edits), provider),
    0,
  );

  return [
    `${index + 1}`,
    shorten(exchange.question),
    `${exchange.steps.length}`,
    count(resultTokens),
    shownAs(calls, edits),
  ];
}

function shownAs(calls: ReplayToolCall[], edits: ContextEdits): string {
  const cleared = calls.filter(
    (call) => call.output !== null && shownResult(call, edits) !== call.output,
  );
  if (cleared.length === 0) return "full";
  return cleared.length === calls.length ? "cleared" : "partly cleared";
}

function printClears(clears: ContextClear[], exchanges: ReplayExchange[]) {
  const answerNumbers = numberAnswers(exchanges);

  printTable(
    ["cleared at answer", "step", "tokens before", "after"],
    clears.map(({ messageId, step, tokensBefore, tokensAfter }) => [
      answerNumbers.get(messageId) ?? "-",
      `${step}`,
      count(tokensBefore),
      count(tokensAfter),
    ]),
  );
}

/** Each succeeded answer's number in the first table. */
function numberAnswers(exchanges: ReplayExchange[]): Map<MessageId, string> {
  return new Map(
    exchanges.map((exchange, index) => [exchange.messageId, `${index + 1}`]),
  );
}

function printSteps(usage: StepUsage[], exchanges: ReplayExchange[]) {
  const answerNumbers = numberAnswers(exchanges);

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
