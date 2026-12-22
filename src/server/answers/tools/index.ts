import { findDocumentsTool } from "./find-documents";
import { listFolderTool } from "./list-folder";
import { readDocumentTool } from "./read-document";
import { semanticSearchTool } from "./semantic-search";
import type { AnswerTool, ToolContext, ToolResult } from "./types";

export type { AnswerTool, ToolContext, ToolResult, ToolSource } from "./types";

/**
 * The tools every answer gets, sorted by name. The order is part of every
 * request, so it must stay stable: a different order on a later request
 * changes the replayed prefix and loses the provider's cache.
 */
export const answerTools: AnswerTool[] = [
  findDocumentsTool,
  listFolderTool,
  readDocumentTool,
  semanticSearchTool,
].toSorted((a, b) => (a.definition.name < b.definition.name ? -1 : 1));

/**
 * Runs one tool call from the model. Never throws: an unknown tool, invalid
 * input or a failure becomes `ok: false` with a short reason for the model.
 * A failure's details go only to the server log.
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
