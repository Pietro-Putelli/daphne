// An interactive chat with the answer agent, for trying it by hand:
//
//   bun run chat [--data-source <name> …]   (or make chat [DATA_SOURCES="a b"])
//
// Each run starts a new conversation, over every data source unless some are
// named, and every question goes into it. Answers render as Markdown one
// finished block at a time; tool calls show as dim lines. Ctrl-C cancels an
// answer and returns to the prompt; Ctrl-C or Ctrl-D at an empty prompt
// quits. A local test tool: `bun run ask` stays the one-shot command the
// evaluations use.
import { createInterface } from "node:readline";
import { parseArgs, styleText } from "node:util";
import { marked } from "marked";
import { markedTerminal } from "marked-terminal";
import {
  answerQuestion,
  citationLine,
  citeDirective,
  createConversation,
  parseCitedRefs,
  questionError,
  type AnswerEvent,
  type AnswerOutcome,
  type AnswerUsage,
  type Citation,
  type Conversation,
} from "@/server/answers";
import { getDb } from "@/server/db";
import {
  findDataSources,
  listDataSources,
  type DataSource,
} from "@/server/documents";
import { answerModelSpec } from "@/server/env";

const { values } = parseArgs({
  args: Bun.argv.slice(2),
  options: { "data-source": { type: "string", multiple: true } },
});
const names = values["data-source"] ?? [];

marked.use(
  markedTerminal({
    reflowText: true,
    width: Math.min(process.stdout.columns || 80, 100),
  }),
);

const prompt = `${styleText(["bold", "cyan"], "you ›")} `;
const history: string[] = [];

/** A list item's first line: `- `, `* `, `+ `, `1. ` or `1) `. */
const listItem = /^\s*([-*+]|\d+[.)])\s/;

try {
  await chat();
} finally {
  await getDb().close();
}

async function chat() {
  const dataSources = await chatDataSources();
  if (!dataSources) return;

  console.log(
    styleText(
      "dim",
      `Asking ${dataSources.map((dataSource) => dataSource.name).join(", ")} with ${answerModelSpec(process.env.ANSWER_MODEL)}. Ctrl-C cancels an answer; Ctrl-C or Ctrl-D at an empty prompt quits.\n`,
    ),
  );

  // Created at the first question, so quitting at once leaves nothing.
  let conversation: Conversation | null = null;

  for (;;) {
    const question = await readQuestion();
    if (question === null) break;
    if (question.trim() === "") continue;

    const invalid = questionError(question);
    if (invalid) {
      console.log(styleText("red", invalid));
      continue;
    }

    conversation ??= await createConversation(
      dataSources.map((dataSource) => dataSource.id),
    );
    await answerOnce(conversation, question);
  }
}

/** The named data sources, or all of them; null after printing why not. */
async function chatDataSources(): Promise<DataSource[] | null> {
  if (names.length === 0) {
    const dataSources = await listDataSources();
    if (dataSources.length === 0) {
      console.error(
        styleText("red", "No data sources yet: run make dev-data."),
      );
      process.exitCode = 1;
      return null;
    }
    return dataSources;
  }

  const { dataSources, missing } = await findDataSources(names);
  if (missing.length > 0) {
    console.error(
      styleText("red", `Unknown data sources: ${missing.join(", ")}`),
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
  const startedAt = performance.now();
  const controller = new AbortController();
  // Citation numbers, by first appearance across the whole answer.
  const numbers = new Map<string, number>();
  const markdown = blockRenderer((block) =>
    process.stdout.write(
      `${marked.parse(numberCitations(block, numbers), { async: false }).trimEnd()}\n\n`,
    ),
  );

  const stopWatching = watchCtrlC(() => {
    if (controller.signal.aborted) process.exit(130);
    controller.abort();
    markdown.flush();
    console.log(styleText("dim", "Cancelling…"));
  });

  process.stdout.write("\n");
  let outcome: AnswerOutcome;
  try {
    outcome = await answerQuestion({
      conversation,
      question,
      signal: controller.signal,
      onEvent: (event) => printEvent(event, markdown),
    });
  } finally {
    stopWatching();
  }
  markdown.flush();

  if (outcome.kind === "answered") {
    printUsage(outcome.usage, startedAt);
    printSources(outcome.citations, numbers);
  } else if (outcome.kind === "failed") {
    console.log(styleText("red", `Failed: ${outcome.error}`));
    printUsage(outcome.usage, startedAt);
  } else if (outcome.kind === "cancelled") {
    console.log(styleText("dim", "cancelled\n"));
  } else {
    console.log(styleText("red", outcome.reason));
  }
}

function printEvent(event: AnswerEvent, markdown: BlockRenderer) {
  if (event.type === "text") {
    markdown.write(event.delta);
  } else if (event.type === "tool") {
    markdown.flush();
    console.log(
      styleText(
        "dim",
        `  · ${event.name} ${shorten(JSON.stringify(event.input))}`,
      ),
    );
  } else if (event.type === "tool-result" && !event.ok) {
    console.log(styleText("dim", `  · ${event.name} returned an error`));
  }
}

/**
 * `:cite[k3x,p9a]` becomes `[1][2]`, numbering each ref the first time it
 * appears. A block is whole paragraphs, so a directive is never split.
 */
function numberCitations(block: string, numbers: Map<string, number>): string {
  return block.replace(citeDirective, (directive) =>
    parseCitedRefs(directive)
      .map((ref) => `[${citationNumber(ref, numbers)}]`)
      .join(""),
  );
}

function citationNumber(ref: string, numbers: Map<string, number>): number {
  const number = numbers.get(ref) ?? numbers.size + 1;
  numbers.set(ref, number);
  return number;
}

/** The Sources list, numbered as the answer showed them. */
function printSources(citations: Citation[], numbers: Map<string, number>) {
  if (citations.length === 0) return;

  const lines = citations
    .map((citation) => ({
      number: citationNumber(citation.ref, numbers),
      citation,
    }))
    .toSorted((a, b) => a.number - b.number)
    .map(({ number, citation }) => citationLine(number, citation));
  console.log(styleText("dim", ["Sources", ...lines, ""].join("\n")));
}

function printUsage(
  { steps, inputTokens, cachedInputTokens, outputTokens }: AnswerUsage,
  startedAt: number,
) {
  const seconds = ((performance.now() - startedAt) / 1000).toFixed(1);
  console.log(
    styleText(
      "dim",
      `${steps} ${steps === 1 ? "step" : "steps"} · ${tokenCount(inputTokens + outputTokens)} tokens (${tokenCount(cachedInputTokens)} cached) · ${seconds} s\n`,
    ),
  );
}

function tokenCount(tokens: number): string {
  return tokens < 1000 ? `${tokens}` : `${Math.round(tokens / 1000)}k`;
}

type BlockRenderer = { write(delta: string): void; flush(): void };

/**
 * Buffers streamed Markdown and renders it one finished block at a time: a
 * paragraph or table once a blank line ends it, a code block once its
 * closing fence arrives. Rendering word by word would break tables and
 * lists; waiting for the whole answer would hide it until the end.
 *
 * A list is one block even across blank lines and the code blocks inside its
 * items: split, each part would be numbered from 1 again. So a blank line in
 * a list ends it only once the next line is neither indented nor a new item.
 */
function blockRenderer(render: (block: string) => void): BlockRenderer {
  let pending = "";
  let scanned = 0;
  let fence: { marker: string; isInListItem: boolean } | null = null;
  let isList: boolean | null = null;
  let listBreakAt: number | null = null;

  const emit = (end: number) => {
    const block = pending.slice(0, end);
    pending = pending.slice(end);
    isList = null;
    listBreakAt = null;
    if (block.trim() !== "") render(block);
  };

  return {
    write(delta) {
      pending += delta;
      let lineStart = scanned;
      for (;;) {
        const newline = pending.indexOf("\n", lineStart);
        if (newline < 0) break;

        const line = pending.slice(lineStart, newline);
        lineStart = newline + 1;
        const marker = /^\s*(`{3,}|~{3,})/.exec(line)?.[1] ?? null;
        const isBlank = line.trim() === "";

        if (fence !== null) {
          if (marker?.startsWith(fence.marker)) {
            const isInListItem = fence.isInListItem;
            fence = null;
            if (!isInListItem) {
              emit(lineStart);
              lineStart = 0;
            }
          }
          continue;
        }

        if (listBreakAt !== null && !isBlank) {
          if (/^\s/.test(line) || listItem.test(line)) {
            listBreakAt = null;
          } else {
            const end = listBreakAt;
            emit(end);
            lineStart -= end;
          }
        }

        if (isList === null && !isBlank) isList = listItem.test(line);

        if (marker !== null) {
          fence = { marker, isInListItem: isList === true };
        } else if (isBlank && isList) {
          listBreakAt = lineStart;
        } else if (isBlank) {
          emit(lineStart);
          lineStart = 0;
        }
      }
      scanned = lineStart;
    },
    flush() {
      emit(pending.length);
      scanned = 0;
      fence = null;
    },
  };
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

function shorten(text: string | undefined): string {
  if (text === undefined) return "";
  return text.length > 120 ? `${text.slice(0, 119)}…` : text;
}
