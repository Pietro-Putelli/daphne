// How `bun run ask` and `bun run chat` show an answer in a terminal: a
// reading column centred in the window, Markdown rendered one finished block
// at a time, citations numbered [1], [2] in order of appearance, and each
// tool call as one quiet line. Not a command: the two commands share it.
//
// Nothing here is red: errors are part of a normal run (a tool the model
// called badly, a cancelled answer) and show in yellow.
import { styleText } from "node:util";
import { Marked, type Token } from "marked";
import { markedTerminal } from "marked-terminal";
import {
  citationLine,
  citeDirective,
  parseCitedRefs,
  type AnswerEvent,
  type AnswerOutcome,
  type AnswerUsage,
  type Citation,
  type ContextEvent,
} from "@/server/answers";

/** What a command needs to show one answer as it runs. */
export type AnswerView = {
  /** Shows one event of the run; `done` shows how it ended. */
  showEvent(event: AnswerEvent): void;
  /** A line about the run, such as how to continue the conversation. */
  showNote(text: string): void;
  /** A problem the reader should notice, such as an invalid question. */
  showWarning(text: string): void;
};

/** Characters per line of answer text: a comfortable reading measure. */
const maxColumnWidth = 76;

/** Width of a tool line's verb, so the details line up. */
const verbWidth = 8;

/**
 * The view for one answer, writing to stdout. Create one per answer: it
 * numbers citations and times the run from its creation.
 */
export function readingView(): AnswerView {
  const startedAt = performance.now();
  const column = readingColumn();
  const markdown = new Marked(
    markedTerminal({ reflowText: true, width: column.width }),
    { walkTokens: makeListItemsParagraphs },
  );
  const numbers = new Map<string, number>();
  let last: "text" | "line" | null = null;

  const writeLines = (text: string) => {
    const lines = text.split("\n").map((line) => column.indent(line));
    process.stdout.write(`${lines.join("\n")}\n`);
  };

  const blocks = blockRenderer((block) => {
    if (last === "line") process.stdout.write("\n");

    // marked-terminal leaves whitespace-only lines around nested lists.
    const rendered = markdown
      .parse(numberCitations(block, numbers), { async: false })
      .replace(/\n(?:[ \t]*\n){2,}/g, "\n\n")
      .trimEnd();
    writeLines(`${rendered}\n`);
    last = "text";
  });

  const writeLine = (line: string) => {
    blocks.flush();
    writeLines(line);
    last = "line";
  };

  const showStep = (verb: string, detail: string) => {
    writeLine(
      `${styleText("cyan", verb.padEnd(verbWidth))}${styleText("dim", column.fit(detail, verbWidth))}`,
    );
  };

  const showOutcome = (outcome: AnswerOutcome) => {
    blocks.flush();
    if (last === "line") process.stdout.write("\n");

    const seconds = (performance.now() - startedAt) / 1000;
    if (outcome.kind === "answered") {
      writeLine(styleText("dim", usageLine(outcome.usage, seconds)));
      showSources(outcome.citations);
    } else if (outcome.kind === "failed") {
      writeLine(styleText("yellow", `Failed: ${outcome.error}`));
      writeLine(styleText("dim", usageLine(outcome.usage, seconds)));
    } else if (outcome.kind === "cancelled") {
      writeLine(styleText("dim", "Cancelled."));
    } else {
      writeLine(styleText("yellow", outcome.reason));
    }
  };

  const showSources = (citations: Citation[]) => {
    if (citations.length === 0) return;

    const lines = citations
      .map((citation) => ({
        number: citationNumber(citation.ref, numbers),
        citation,
      }))
      .toSorted((a, b) => a.number - b.number)
      .map(({ number, citation }) =>
        column.wrap(citationLine(number, citation), 4),
      );
    writeLine(styleText("dim", ["", "Sources", ...lines].join("\n")));
  };

  return {
    showEvent(event) {
      if (event.type === "text") {
        blocks.write(event.delta);
      } else if (event.type === "tool") {
        const { verb, detail } = describeToolCall(event.name, event.input);
        showStep(verb, detail);
      } else if (event.type === "context") {
        showStep("context", contextChange(event));
      } else if (event.type === "tool-result" && !event.ok) {
        const { verb } = describeToolCall(event.name, undefined);
        writeLine(
          styleText(
            "yellow",
            `${verb.padEnd(verbWidth)}${column.wrap(`✗ ${event.error}`, verbWidth)}`,
          ),
        );
      } else if (event.type === "done") {
        showOutcome(event.outcome);
      }
    },
    showNote(text) {
      writeLine(styleText("dim", text));
    },
    showWarning(text) {
      writeLine(styleText("yellow", text));
    },
  };
}

const contextChanges: Record<ContextEvent["change"], string> = {
  cleared: "cleared old results",
  summarizing: "summarizing the oldest questions…",
  summarized: "summarized the oldest questions",
  shrunk: "too long: removed older text",
};

/** `cleared old results (13,100 → 3,600 tokens)`, for a `context` event. */
export function contextChange(event: ContextEvent): string {
  const change = contextChanges[event.change];
  if (event.change === "summarizing") {
    return change;
  }

  const format = (count: number) => count.toLocaleString("en-US");
  return `${change} (${format(event.tokensBefore)} → ${format(event.tokensAfter)} tokens)`;
}

/**
 * Renders a tight list's items like a loose list's. marked-terminal neither
 * formats the inline Markdown (`**bold**`) of a tight list item nor wraps it
 * to the column; it does both for paragraphs, which a loose list's items are.
 * Loose and tight lists look the same in a terminal, without blank lines.
 */
function makeListItemsParagraphs(token: Token) {
  if (token.type !== "list_item" || !token.tokens) return;

  token.tokens = token.tokens.map((child): Token =>
    child.type === "text" && child.tokens
      ? {
          type: "paragraph",
          raw: child.raw,
          text: child.text,
          tokens: child.tokens,
        }
      : child,
  );
}

/**
 * The centred column: at most `maxColumnWidth` wide, with equal margins.
 * Read once per answer, so resizing the window applies from the next one.
 */
function readingColumn() {
  const windowWidth = process.stdout.columns || 80;
  const width = Math.min(maxColumnWidth, windowWidth - 4);
  const margin = " ".repeat(Math.max(2, Math.floor((windowWidth - width) / 2)));

  return {
    width,
    indent: (line: string) => (line === "" ? "" : `${margin}${line}`),
    /** `text` cut to one line of the column after `used` characters. */
    fit: (text: string, used = 0) => {
      const room = width - used;
      return text.length > room ? `${text.slice(0, room - 1)}…` : text;
    },
    /**
     * `text` wrapped at spaces into lines of `width - hang` characters,
     * every line after the first indented by `hang`: for text that must be
     * read whole, such as an error or a document id.
     */
    wrap: (text: string, hang: number) => {
      const room = width - hang;
      const lines = [""];
      for (const word of text.split(" ")) {
        const current = lines[lines.length - 1];
        if (current === "" || current.length + 1 + word.length <= room) {
          lines[lines.length - 1] =
            current === "" ? word : `${current} ${word}`;
        } else {
          lines.push(word);
        }
      }
      return lines.join(`\n${" ".repeat(hang)}`);
    },
  };
}

/**
 * A tool call as a verb and its arguments in words, e.g. `read` and
 * `rust-rfcs/2094-nll.md · grep "Problem case"`. The input comes from the
 * model and is shown as given, valid or not.
 */
function describeToolCall(
  name: string,
  input: unknown,
): { verb: string; detail: string } {
  const text = (key: string) => {
    const value: unknown =
      typeof input === "object" && input !== null
        ? Reflect.get(input, key)
        : undefined;
    if (value === undefined || value === null) return null;
    return typeof value === "string" ? value : JSON.stringify(value);
  };
  const parts = (...fields: (string | null)[]) =>
    fields.filter((field) => field !== null).join(" · ");
  const labelled = (label: string, key: string) => {
    const value = text(key);
    return value === null ? null : `${label} ${value}`;
  };
  const quoted = (key: string) => {
    const value = text(key);
    return value === null ? null : `"${value}"`;
  };

  if (name === "semantic_search") {
    return {
      verb: "search",
      detail: parts(
        quoted("query"),
        labelled("in", "under"),
        labelled("tags", "tags"),
        labelled("updated after", "updatedAfter"),
      ),
    };
  }
  if (name === "read_document") {
    const grep = quoted("grep");
    return {
      verb: "read",
      detail: parts(
        text("id"),
        grep === null ? null : `grep ${grep}`,
        labelled("from", "offset"),
      ),
    };
  }
  if (name === "find_documents") {
    return {
      verb: "find",
      detail: parts(
        quoted("title"),
        labelled("in", "under"),
        labelled("tags", "tags"),
        labelled("limit", "limit"),
        labelled("from", "offset"),
      ),
    };
  }
  if (name === "find_tags") {
    return {
      verb: "tags",
      detail: parts(
        quoted("query") ?? "every kind",
        labelled("in", "under"),
        labelled("with", "tags"),
      ),
    };
  }
  if (name === "list_folder") {
    return {
      verb: "list",
      detail: parts(
        text("folder") ?? "the data sources",
        labelled("after", "after"),
      ),
    };
  }
  if (name === "open_ref") {
    const find = quoted("find");
    return {
      verb: "reopen",
      detail: parts(
        text("ref"),
        find === null ? null : `find ${find}`,
        labelled("from", "offset"),
      ),
    };
  }
  return {
    verb: name,
    detail: input === undefined ? "" : JSON.stringify(input),
  };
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

function usageLine(
  { steps, inputTokens, cachedInputTokens, outputTokens }: AnswerUsage,
  seconds: number,
): string {
  const stepCount = `${steps} ${steps === 1 ? "step" : "steps"}`;
  const tokens = `${tokenCount(inputTokens + outputTokens)} tokens (${tokenCount(cachedInputTokens)} cached)`;
  return `${stepCount} · ${tokens} · ${seconds.toFixed(1)} s`;
}

function tokenCount(tokens: number): string {
  return tokens < 1000 ? `${tokens}` : `${Math.round(tokens / 1000)}k`;
}

/** A list item's first line: `- `, `* `, `+ `, `1. ` or `1) `. */
const listItem = /^\s*([-*+]|\d+[.)])\s/;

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
