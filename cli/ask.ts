// Asks a question and streams the answer:
//
//   bun run ask "<question>" --data-source <name> [--data-source …]
//   bun run ask "<question>" --conversation <uid>
//
// With --data-source it starts a conversation over those data sources; with
// --conversation it asks a follow-up in one. The answer streams to stdout;
// tool calls, the run's cost and how to continue go to stderr. Ctrl-C
// cancels the answer (exit 130); a second Ctrl-C quits at once.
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

const controller = new AbortController();
process.on("SIGINT", () => {
  if (controller.signal.aborted) process.exit(130);
  controller.abort();
  console.error("\nCancelling… (Ctrl-C again to quit now)");
});

const startedAt = performance.now();
let isMidLine = false;

try {
  const conversation = await openConversation();
  if (conversation) {
    const outcome = await answerQuestion({
      conversation,
      question,
      signal: controller.signal,
      onEvent: printEvent,
    });
    endLine();

    if (outcome.kind === "answered") {
      printUsage(outcome.usage);
      // stdout keeps the raw :cite[…] directives, for scripts and the evals.
      if (outcome.citations.length > 0) {
        console.error("\nSources");
        for (const [index, citation] of outcome.citations.entries()) {
          console.error(citationLine(index + 1, citation));
        }
      }
      console.error(`Continue with --conversation ${conversation.uid}`);
    } else if (outcome.kind === "failed") {
      printUsage(outcome.usage);
      console.error(`Failed: ${outcome.error}`);
      process.exitCode = 1;
    } else if (outcome.kind === "cancelled") {
      console.error("cancelled");
      process.exitCode = 130;
    } else {
      console.error(outcome.reason);
      process.exitCode = 1;
    }
  }
} catch (error) {
  endLine();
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
      console.error(`No conversation ${values.conversation}.`);
      process.exitCode = 1;
    }
    return conversation;
  }

  const { dataSources, missing } = await findDataSources(names);
  if (missing.length > 0) {
    console.error(`Unknown data sources: ${missing.join(", ")}`);
    process.exitCode = 1;
    return null;
  }
  return createConversation(dataSources.map((dataSource) => dataSource.id));
}

function printEvent(event: AnswerEvent) {
  if (event.type === "text") {
    process.stdout.write(event.delta);
    isMidLine = !event.delta.endsWith("\n");
  } else if (event.type === "tool") {
    endLine();
    console.error(`· ${event.name} ${shorten(JSON.stringify(event.input))}`);
  } else if (event.type === "tool-result" && !event.ok) {
    endLine();
    console.error(`· ${event.name} returned an error`);
  }
}

function endLine() {
  if (isMidLine) process.stdout.write("\n");
  isMidLine = false;
}

function printUsage({ steps, inputTokens, outputTokens }: AnswerUsage) {
  const seconds = ((performance.now() - startedAt) / 1000).toFixed(1);
  const format = (count: number) => count.toLocaleString("en-US");
  console.error(
    `\n[${steps} ${steps === 1 ? "step" : "steps"}, ${format(inputTokens)} input + ${format(outputTokens)} output tokens, ${seconds} s]`,
  );
}

function shorten(text: string | undefined): string {
  if (text === undefined) return "";
  return text.length > 160 ? `${text.slice(0, 159)}…` : text;
}
