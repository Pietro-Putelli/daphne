import type { DataSource } from "@/server/documents";
import type { LlmTool } from "@/server/llm";

/** What a tool may read and how much, for one call. */
export type ToolContext = {
  /**
   * The conversation's data sources: the only ones a tool may read. Ids and
   * filters from the model can narrow this, never widen it.
   */
  dataSources: DataSource[];
  /** Chunks this `semantic_search` call may return (decision 6). */
  searchTopK: number;
};

/**
 * What the model receives. `ok: false` reaches it as an errored tool result.
 * `output` is all the model sees, so it never holds internal details.
 */
export type ToolResult = { ok: boolean; output: string };

export type AnswerTool = {
  definition: LlmTool;
  run(input: unknown, context: ToolContext): Promise<ToolResult>;
};
