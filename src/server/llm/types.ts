// Daphne's own provider-neutral view of a model call. The answer loop, the
// stored conversation rows and the replay speak only these types; each
// provider adapter in `providers/` converts them to and from its SDK.

/**
 * One piece of a model turn. Turns are replayed on every later call, so
 * thinking lets the model continue its plan across tool steps.
 *
 * Contracts:
 * - Keep the produced order: thinking is tied to what precedes it, so a
 *   reordered turn silently loses it and misses the prompt cache.
 * - `provider` parts (e.g. thinking) are opaque: never edit them, and send
 *   them only to the provider named in them.
 */
export type LlmPart =
  | { type: "text"; text: string }
  | { type: "tool_call"; id: string; name: string; input: unknown }
  | { type: "provider"; provider: string; data: unknown };

/** The text among `parts`, joined: what a turn says, without its thinking. */
export function textOf(parts: LlmPart[]): string {
  return parts
    .flatMap((part) => (part.type === "text" ? [part.text] : []))
    .join("");
}

export type LlmMessage =
  | { role: "user"; text: string }
  // Our instruction mid-conversation, e.g. "answer now" on the last step.
  // Only valid right after a user or tool_results message.
  | { role: "system_note"; text: string }
  | { role: "assistant"; parts: LlmPart[] }
  | { role: "tool_results"; results: LlmToolResult[] };

/** `callId` is the `id` of the `tool_call` part this result answers. */
export type LlmToolResult = {
  callId: string;
  output: string;
  isError: boolean;
};

/** A tool the model may call. `inputSchema` is the JSON Schema of its input object. */
export type LlmTool = {
  name: string;
  description: string;
  inputSchema: {
    type: "object";
    properties: Record<string, unknown>;
    required?: string[];
  };
};

/**
 * Why a turn ended. `stop` is the neutral reason the loop decides on;
 * `rawStop` is the provider's own value and is for logs only, never for
 * decisions, so a new provider value can't change the loop's behaviour.
 */
export type LlmStop = "end" | "tool_calls" | "max_tokens" | "refused" | "other";

export type LlmTurn = {
  parts: LlmPart[];
  stop: LlmStop;
  rawStop: string;
  /**
   * `inputTokens` counts the whole prompt, cached or not;
   * `cachedInputTokens` is the part read from the provider's prompt cache.
   */
  usage: {
    inputTokens: number;
    cachedInputTokens: number;
    outputTokens: number;
  };
};

export type LlmTurnRequest = {
  system: string;
  tools: LlmTool[];
  messages: LlmMessage[];
  /** "none" still sends the tools, so the prompt stays the same and cached. */
  toolChoice: "auto" | "none";
  signal?: AbortSignal;
  /** Called with each piece of answer text as it streams; not with thinking. */
  onTextDelta?: (delta: string) => void;
};

export type LlmProvider = "anthropic" | "openai";

export interface LlmClient {
  readonly provider: LlmProvider;
  readonly model: string;

  /**
   * Runs one model turn. Throws `LlmError` when the provider fails, and the
   * SDK's own abort error when `signal` aborts.
   */
  runTurn(request: LlmTurnRequest): Promise<LlmTurn>;
}

export type LlmErrorKind =
  | "context_too_long"
  | "rate_limited"
  | "unavailable"
  | "invalid_request"
  | "other";

/**
 * A provider call failed. The message is the provider's and may be logged;
 * it is not meant for users. The original error is kept as `cause`.
 */
export class LlmError extends Error {
  override name = "LlmError";

  constructor(
    readonly kind: LlmErrorKind,
    message: string,
    options?: { cause?: unknown },
  ) {
    super(message, options);
  }
}
