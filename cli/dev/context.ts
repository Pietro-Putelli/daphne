// Prints how much of the model's context a conversation takes, without asking
// anything:
//
//   bun run context <uid>
//
// First the size of the request the next question would build on, question by
// question, with old results and questions as that request shows them; then
// each time room was made, and how; then what each past model call was expected
// to hold and what the provider reported. The budget and the sizes are in the
// answer model's tokens.
import {
  contextLimits,
  estimateRequest,
  estimateTokens,
  findConversation,
  loadContext,
  loadContextEdits,
  loadReplayRows,
  loadStepUsage,
  shownResult,
  type ContextEdit,
  type ContextLimits,
  type MessageId,
  type ReplayExchange,
  type ReplayToolCall,
  type StepUsage,
} from "@/server/answers";
import { getDb } from "@/server/db";
import { KNOBS } from "@/server/knobs";
import { parseModelSpec } from "@/server/llm";

const uid = Bun.argv[2];
if (Bun.argv.length !== 3 || !uid) {
  console.error("Usage: bun run context <uid>");
  process.exit(2);
}

const { provider } = parseModelSpec(KNOBS.answerModel);

try {
  const conversation = await findConversation(uid);

  if (!conversation) {
    console.error(`No conversation ${uid}.`);
    process.exitCode = 1;
  } else {
    const exchanges = await loadReplayRows(conversation.id);
    const context = await loadContext(conversation.id);
    const edits = await loadContextEdits(conversation.id);
    const usage = await loadStepUsage(conversation.id);

    const tokens = estimateRequest(context, provider);
    printBudget(tokens, contextLimits(KNOBS.answerModel));

    printTable(
      ["#", "question", "steps", "results, tokens", "shown as"],
      exchanges.map((exchange, index) =>
        exchangeRow(exchange, index, context.edit),
      ),
    );
    console.log();
    if (edits.length > 0) {
      printEdits(edits, exchanges);
      console.log();
    }
    printSteps(usage, exchanges);
    printLegend({ exchanges, edits, usage });
  }
} finally {
  await getDb().close();
}

function printBudget(tokens: number, limits: ContextLimits) {
  const nextRequest = `next request about ${count(tokens)} tokens`;
  const percent = Math.round((tokens / limits.budget) * 100);
  console.log(
    `Budget ${count(limits.budget)}, makes room above ${count(limits.clearAbove)} · ${nextRequest} (${percent}%)\n`,
  );
}

/** The next request shows a summary, or a plain list, instead of it. */
function isReplaced(
  { messageId }: ReplayExchange,
  edit: ContextEdit | null,
): boolean {
  const summary = edit?.summary ?? null;
  return summary !== null && messageId <= summary.throughMessageId;
}

function exchangeRow(
  exchange: ReplayExchange,
  index: number,
  edit: ContextEdit | null,
): string[] {
  const start = [
    `${index + 1}`,
    shorten(exchange.question),
    `${exchange.steps.length}`,
  ];
  if (isReplaced(exchange, edit)) {
    return [...start, "0", "replaced"];
  }

  const calls = exchange.steps.flatMap((step) => step.toolCalls);
  const resultTokens = calls.reduce(
    (total, call) => total + estimateTokens(shownResult(call, edit), provider),
    0,
  );

  return [...start, count(resultTokens), shownAs(calls, edit)];
}

function shownAs(calls: ReplayToolCall[], edit: ContextEdit | null): string {
  const cleared = calls.filter(
    (call) => call.output !== null && shownResult(call, edit) !== call.output,
  );
  if (cleared.length === 0) return "full";
  return cleared.length === calls.length ? "cleared" : "partly cleared";
}

function printEdits(edits: ContextEdit[], exchanges: ReplayExchange[]) {
  const answerNumbers = numberAnswers(exchanges);

  const rows = edits.map((edit, index) => {
    // Each edit repeats what the one before it left out: show what it added.
    const previous = index > 0 ? edits[index - 1] : null;
    const { clearedThrough, summary } = edit;
    const isNewClear = clearedThrough !== (previous?.clearedThrough ?? null);
    const isNewSummary = summary?.text !== previous?.summary?.text;

    return [
      answerNumbers.get(edit.messageId) ?? "-",
      `${edit.step}`,
      isNewClear ? "yes" : "-",
      summary && isNewSummary
        ? `through answer ${answerNumbers.get(summary.throughMessageId) ?? "-"}, ${count(summary.text.split(/\s+/).length)} words`
        : "-",
    ];
  });
  printTable(
    ["room made at answer", "step", "results cleared", "questions replaced"],
    rows,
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
}

function printLegend({
  exchanges,
  edits,
  usage,
}: {
  exchanges: ReplayExchange[];
  edits: ContextEdit[];
  usage: StepUsage[];
}) {
  const answerNumbers = numberAnswers(exchanges);

  if ([...edits, ...usage].some((row) => !answerNumbers.has(row.messageId))) {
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
