// An interactive chat with the answer agent, for trying it by hand:
//
//   bun run chat [--data-source <name> …]   (or make chat [DATA_SOURCES="a b"])
//   bun run chat --conversation <uid>       (or make chat CONVERSATION=<uid>)
//
// Each run starts a new conversation, over every data source unless some are
// named, or continues the one given, over its own data sources. Every question
// goes into it, and quitting prints its uid. Answers show in reading mode
// (cli/answer-view.ts), like `bun run ask` in a terminal. Ctrl-C cancels an
// answer and returns to the prompt; Ctrl-C or Ctrl-D at an empty prompt
// quits. A local test tool: `bun run ask` stays the one-shot command the
// evaluations use.
import { createInterface } from "node:readline";
import { parseArgs, styleText } from "node:util";
import {
  answerQuestion,
  createConversation,
  findConversation,
  loadConversationScope,
  questionError,
  type AnswerOutcome,
  type Conversation,
} from "@/server/answers";
import { getDb } from "@/server/db";
import {
  findDataSources,
  listDataSources,
  type DataSource,
} from "@/server/documents";
import { KNOBS } from "@/server/knobs";
import { readingView } from "./answer-view";

const { values } = parseArgs({
  args: Bun.argv.slice(2),
  options: {
    "data-source": { type: "string", multiple: true },
    conversation: { type: "string" },
  },
});

const names = values["data-source"] ?? [];
if (names.length > 0 && values.conversation !== undefined) {
  console.error(
    "Usage: bun run chat [--data-source <name> … | --conversation <uid>]",
  );
  process.exit(2);
}

const prompt = `${styleText(["bold", "cyan"], "you ›")} `;
const history: string[] = [];

try {
  await chat();
} finally {
  await getDb().close();
}

async function chat() {
  // Without a uid, created at the first question, so quitting at once leaves
  // nothing.
  let conversation: Conversation | null = null;

  if (values.conversation !== undefined) {
    conversation = await findConversation(values.conversation);
    if (!conversation) {
      console.error(
        styleText("yellow", `No conversation ${values.conversation}.`),
      );
      process.exitCode = 1;
      return;
    }
  }

  const dataSources = conversation
    ? await loadConversationScope(conversation)
    : await chatDataSources();
  if (!dataSources) return;

  console.log(
    styleText(
      "dim",
      `Asking ${dataSources.map((dataSource) => dataSource.name).join(", ")} with ${KNOBS.answerModel}. Ctrl-C cancels an answer; Ctrl-C or Ctrl-D at an empty prompt quits.\n`,
    ),
  );

  for (;;) {
    const question = await readQuestion();
    if (question === null) break;
    if (question.trim() === "") continue;

    const invalid = questionError(question);
    if (invalid) {
      console.log(styleText("yellow", invalid));
      continue;
    }

    conversation ??= await createConversation(
      dataSources.map((dataSource) => dataSource.id),
    );
    await answerOnce(conversation, question);
  }

  if (conversation) {
    console.log(
      styleText(
        "dim",
        `\nContinue with make chat CONVERSATION=${conversation.uid}`,
      ),
    );
  }
}

/** The named data sources, or all of them; null after printing why not. */
async function chatDataSources(): Promise<DataSource[] | null> {
  if (names.length === 0) {
    const dataSources = await listDataSources();
    if (dataSources.length === 0) {
      console.error(
        styleText("yellow", "No data sources yet: run make dev-data."),
      );
      process.exitCode = 1;
      return null;
    }
    return dataSources;
  }

  const { dataSources, missing } = await findDataSources(names);
  if (missing.length > 0) {
    console.error(
      styleText("yellow", `Unknown data sources: ${missing.join(", ")}`),
    );
    process.exitCode = 1;
    return null;
  }
  return dataSources;
}

/**
 * One line from the prompt; null to quit (Ctrl-D, or Ctrl-C on an empty
 * line). Ctrl-C on a line with text drops it and asks again (""). A fresh
 * readline per question: closing it gives the terminal back for the answer.
 */
function readQuestion(): Promise<string | null> {
  const readline = createInterface({
    input: process.stdin,
    output: process.stdout,
    history: [...history],
    terminal: process.stdin.isTTY,
  });

  return new Promise((resolve) => {
    let result: string | null = null;
    readline.on("SIGINT", () => {
      result = readline.line === "" ? null : "";
      if (result === "") process.stdout.write("\n");
      readline.close();
    });
    readline.on("close", () => resolve(result));
    readline.question(prompt, (line) => {
      result = line;
      if (line.trim() !== "") history.unshift(line);
      readline.close();
    });
  });
}

/**
 * Asks one question and prints the answer as it streams. A second Ctrl-C
 * during the answer quits at once; the answer then stays unfinished, which
 * replay ignores.
 */
async function answerOnce(
  conversation: Conversation,
  question: string,
): Promise<void> {
  const controller = new AbortController();
  const view = readingView();

  const stopWatching = watchCtrlC(() => {
    if (controller.signal.aborted) process.exit(130);
    controller.abort();
    view.showNote("Cancelling…");
  });

  process.stdout.write("\n");
  let outcome: AnswerOutcome;
  try {
    outcome = await answerQuestion({
      conversation,
      question,
      signal: controller.signal,
      onEvent: view.showEvent,
    });
  } finally {
    stopWatching();
  }

  // An invalid question ends before any event, so `done` never shows it.
  if (outcome.kind === "invalid") view.showWarning(outcome.reason);
  process.stdout.write("\n");
}

/**
 * Reads Ctrl-C as a key while an answer runs. The terminal stays in raw
 * mode, so Ctrl-C never becomes a SIGINT: it would also reach `make` and
 * `bun run`, which would exit and leave the chat without its terminal.
 * Other keys are ignored until the prompt returns.
 */
function watchCtrlC(onCtrlC: () => void): () => void {
  if (!process.stdin.isTTY) {
    process.on("SIGINT", onCtrlC);
    return () => process.off("SIGINT", onCtrlC);
  }

  const onData = (data: Buffer) => {
    if (data.includes(3)) onCtrlC();
  };
  process.stdin.setRawMode(true);
  process.stdin.on("data", onData);
  process.stdin.resume();

  return () => {
    process.stdin.off("data", onData);
    process.stdin.setRawMode(false);
    process.stdin.pause();
  };
}
