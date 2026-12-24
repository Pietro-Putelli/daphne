// Asks a question and streams the answer:
//
//   bun run ask "<question>" --data-source <name> [--data-source …]
//   bun run ask "<question>" --conversation <uid>
//
// With --data-source it starts a conversation over those data sources; with
// --conversation it asks a follow-up in one. Ctrl-C cancels the answer (exit
// 130); a second Ctrl-C quits at once.
//
// In a terminal the answer shows in reading mode (cli/answer-view.ts), all on
// stdout. Piped, stdout holds only the raw answer, :cite[…] directives
// included, for scripts and the evals; tool calls, the run's cost and how to
// continue go to stderr.
import { parseArgs } from "node:util";
import {
  answerQuestion,
  citationLine,
  createConversation,
  findConversation,
  questionError,
  type AnswerEvent,
  type AnswerUsage,
  type Conversation,
} from "@/server/answers";
import { getDb } from "@/server/db";
import { findDataSources } from "@/server/documents";
import { contextChange, readingView, type AnswerView } from "./answer-view";

const usage =
  'Usage: bun run ask "<question>" (--data-source <name> [--data-source …] | --conversation <uid>)';

const { values, positionals } = parseArgs({
  args: Bun.argv.slice(2),
  options: {
    "data-source": { type: "string", multiple: true },
    conversation: { type: "string" },
  },
  allowPositionals: true,
});

const names = values["data-source"] ?? [];
const hasOneScope = names.length > 0 !== (values.conversation !== undefined);
if (positionals.length !== 1 || !hasOneScope) {
  console.error(usage);
  process.exit(2);
}

const question = positionals[0];
const invalid = questionError(question);
if (invalid) {
  console.error(invalid);
  process.exit(2);
}

const view = process.stdout.isTTY ? readingView() : plainView();

const controller = new AbortController();
process.on("SIGINT", () => {
  if (controller.signal.aborted) process.exit(130);
  controller.abort();
  view.showNote("Cancelling… (Ctrl-C again to quit now)");
});

try {
  const conversation = await openConversation();
  if (conversation) {
    const outcome = await answerQuestion({
      conversation,
      question,
      signal: controller.signal,
      onEvent: view.showEvent,
    });

    if (outcome.kind === "answered") {
      view.showNote(`Continue with --conversation ${conversation.uid}`);
    } else if (outcome.kind === "failed") {
      process.exitCode = 1;
    } else if (outcome.kind === "cancelled") {
      process.exitCode = 130;
    } else {
      // An invalid question ends before any event, so `done` never shows it.
      view.showWarning(outcome.reason);
      process.exitCode = 1;
    }
  }
} catch (error) {
  console.error("The answer failed:", error);
  process.exitCode = 1;
} finally {
  await getDb().close();
}

/** The conversation to ask in, or null after printing why there is none. */
async function openConversation(): Promise<Conversation | null> {
  if (values.conversation !== undefined) {
    const conversation = await findConversation(values.conversation);
    if (!conversation) {
      view.showWarning(`No conversation ${values.conversation}.`);
      process.exitCode = 1;
    }
    return conversation;
  }

  const { dataSources, missing } = await findDataSources(names);
  if (missing.length > 0) {
    view.showWarning(`Unknown data sources: ${missing.join(", ")}`);
    process.exitCode = 1;
    return null;
  }
  return createConversation(dataSources.map((dataSource) => dataSource.id));
}

/**
 * The output scripts and the evals read: the answer's raw text on stdout,
 * exactly as the model wrote it, and everything else on stderr.
 */
function plainView(): AnswerView {
  const startedAt = performance.now();
  let isMidLine = false;

  const endLine = () => {
    if (isMidLine) process.stdout.write("\n");
    isMidLine = false;
  };
  const showLine = (text: string) => {
    endLine();
    console.error(text);
  };

  const showEvent = (event: AnswerEvent) => {
    if (event.type === "text") {
      process.stdout.write(event.delta);
      isMidLine = !event.delta.endsWith("\n");
    } else if (event.type === "tool") {
      showLine(`· ${event.name} ${shorten(JSON.stringify(event.input))}`);
    } else if (event.type === "context") {
      showLine(`· context ${contextChange(event)}`);
    } else if (event.type === "tool-result" && !event.ok) {
      showLine(`· ${event.name} returned an error: ${event.error}`);
    } else if (event.type === "done") {
      const { outcome } = event;
      const seconds = (performance.now() - startedAt) / 1000;

      if (outcome.kind === "answered") {
        showLine(usageLine(outcome.usage, seconds));
        if (outcome.citations.length > 0) console.error("\nSources");
        for (const [index, citation] of outcome.citations.entries()) {
          console.error(citationLine(index + 1, citation));
        }
      } else if (outcome.kind === "failed") {
        showLine(usageLine(outcome.usage, seconds));
        console.error(`Failed: ${outcome.error}`);
      } else if (outcome.kind === "cancelled") {
        showLine("cancelled");
      }
    }
  };

  return { showEvent, showNote: showLine, showWarning: showLine };
}

function usageLine(
  { steps, inputTokens, outputTokens }: AnswerUsage,
  seconds: number,
): string {
  const format = (count: number) => count.toLocaleString("en-US");
  return `\n[${steps} ${steps === 1 ? "step" : "steps"}, ${format(inputTokens)} input + ${format(outputTokens)} output tokens, ${seconds.toFixed(1)} s]`;
}

function shorten(text: string | undefined): string {
  if (text === undefined) return "";
  return text.length > 160 ? `${text.slice(0, 159)}…` : text;
}
