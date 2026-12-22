import type {
  DataSource,
  DataSourceId,
  DocumentRevisionId,
} from "@/server/documents";
import type { LlmTool } from "@/server/llm";

/** What a tool may read and how much, for one call. */
export type ToolContext = {
  /**
   * The conversation's data sources: the only ones a tool may read. Ids and
   * filters from the model can narrow this, never widen it.
   */
  dataSources: DataSource[];
  /** Chunks this `semantic_search` call may return. */
  searchTopK: number;
  /**
   * The citation refs this call was given, in order: one per document block
   * it may return. Its output shows them, so they are fixed before it runs.
   */
  refs: string[];
};

/** What the model saw under one ref, saved so a citation can be checked. */
export type ToolSource = {
  ref: string;
  dataSourceId: DataSourceId;
  documentId: string;
  revisionId: DocumentRevisionId;
  title: string;
  /** Exactly the text between the block's `<document …>` and `</document>`. */
  text: string;
};

/**
 * What the model receives. `ok: false` reaches it as an errored tool result.
 * `output` is all the model sees, so it never holds internal details.
 */
export type ToolResult = {
  ok: boolean;
  output: string;
  /** One per ref the output shows; absent when it shows none. */
  sources?: ToolSource[];
};

export type AnswerTool = {
  definition: LlmTool;
  run(input: unknown, context: ToolContext): Promise<ToolResult>;
};
