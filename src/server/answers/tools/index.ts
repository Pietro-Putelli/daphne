import { findDocumentsTool } from "./find-documents";
import { findTagsTool } from "./find-tags";
import { listFolderTool } from "./list-folder";
import { openRefTool } from "./open-ref";
import { readDocumentTool } from "./read-document";
import { semanticSearchTool } from "./semantic-search";
import type { AnswerTool, ToolContext, ToolResult } from "./types";

export type { AnswerTool, ToolContext, ToolResult, ToolSource } from "./types";

/**
 * The longest one tool call may run. Longer than the embedder's own retries
 * take on a search (about 57 s), so those end first, with their own error.
 */
const toolTimeoutMs = 60_000;

/**
 * The tools every answer gets, each with the time limit, sorted by name. The
 * order is part of every request, so it must stay stable: a different order on
 * a later request changes the replayed prefix and loses the provider's cache.
 */
export const answerTools: AnswerTool[] = [
  findDocumentsTool,
  findTagsTool,
  listFolderTool,
  openRefTool,
  readDocumentTool,
  semanticSearchTool,
]
  .map((tool) => withTimeout(tool, toolTimeoutMs))
  .toSorted((a, b) => (a.definition.name < b.definition.name ? -1 : 1));

/**
 * Runs one tool call from the model. Never throws: an unknown tool, invalid
 * input, a failure or a timeout becomes `ok: false` with a short reason for
 * the model. A failure's details go only to the server log.
 */
export async function runTool(
  name: string,
  input: unknown,
  context: ToolContext,
): Promise<ToolResult> {
  const tool = answerTools.find(
    (candidate) => candidate.definition.name === name,
  );

  if (!tool) {
    const names = answerTools.map((candidate) => candidate.definition.name);
    return {
      ok: false,
      output: `Unknown tool "${name}". The tools are: ${names.join(", ")}.`,
    };
  }

  try {
    const result = await tool.run(input, context);
    // An error shows no document text, so it can be the source of nothing.
    return result.ok ? result : { ok: false, output: result.output };
  } catch (error) {
    console.error(`Tool ${name} failed:`, error);
    return { ok: false, output: `${name} failed. Try again or another way.` };
  }
}

/**
 * This one makes a run longer than `timeoutMs` throw. The run itself is not
 * stopped, only no longer waited for, and its late result is dropped. That is
 * safe while tools only read: one that writes must be stopped instead.
 */
function withTimeout(tool: AnswerTool, timeoutMs: number): AnswerTool {
  return {
    ...tool,
    run: async (input, context) => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const timeout = new Promise<never>((_, reject) => {
        timer = setTimeout(
          () => reject(new Error(`timed out after ${timeoutMs / 1000} s`)),
          timeoutMs,
        );
      });

      // Settles with whichever comes first: the tool's result or the timeout.
      try {
        return await Promise.race([tool.run(input, context), timeout]);
      } finally {
        clearTimeout(timer);
      }
    },
  };
}
