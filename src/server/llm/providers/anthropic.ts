import Anthropic, {
  APIConnectionError,
  APIError,
  APIUserAbortError,
  AnthropicError,
  InternalServerError,
  RateLimitError,
} from "@anthropic-ai/sdk";
import { KNOBS } from "../../knobs";
import {
  LlmError,
  type LlmClient,
  type LlmMessage,
  type LlmPart,
  type LlmStop,
  type LlmTool,
  type LlmTurn,
  type LlmTurnRequest,
} from "../types";

type BetaMessageParam = Anthropic.Beta.BetaMessageParam;
type BetaContentBlock = Anthropic.Beta.BetaContentBlock;
type BetaContentBlockParam = Anthropic.Beta.BetaContentBlockParam;
type BetaToolUnion = Anthropic.Beta.BetaToolUnion;

const provider = "anthropic";

/**
 * - server-side-fallback: a refusal is retried server-side on the
 *   default fallback model instead of ending the answer.
 * - thinking-binding-controls: lets an old thinking block be dropped, rather
 *   than fail the request, when what preceded it no longer matches.
 */
const betas = [
  "server-side-fallback-2026-07-01",
  "thinking-binding-controls-2026-08-01",
];

/**
 * Calls Claude through the Messages API. Credentials come from the SDK's own
 * lookup (`ANTHROPIC_API_KEY`, or the profile `ant auth login` writes), never
 * from Daphne's code.
 */
export class AnthropicClient implements LlmClient {
  readonly provider = provider;
  private readonly client = new Anthropic();

  constructor(readonly model: string) {}

  async runTurn(request: LlmTurnRequest): Promise<LlmTurn> {
    const stream = this.client.beta.messages.stream(
      {
        model: this.model,
        max_tokens: KNOBS.maxOutputTokens,
        system: request.system,
        messages: request.messages.flatMap(toAnthropicMessages),
        tools: request.tools.map(toAnthropicTool),
        tool_choice: { type: request.toolChoice },
        output_config: { effort: KNOBS.answerEffort },
        // drop_block: replay leaves out thinking it knows is stale, but a later
        // change to the system prompt or the tools would otherwise fail every
        // old conversation.
        thinking: {
          type: "adaptive",
          block_binding: { prefix_mismatch_behavior: "drop_block" },
        },
        cache_control: { type: "ephemeral" },
        fallbacks: "default",
        betas,
      },
      { signal: request.signal },
    );

    const { onTextDelta } = request;
    if (onTextDelta) stream.on("text", (delta) => onTextDelta(delta));

    try {
      const message = await stream.finalMessage();
      const usage = message.usage;
      logDroppedThinking(message);

      return {
        parts: message.content.map(toPart),
        stop: toStop(message.stop_reason),
        rawStop: message.stop_reason ?? "none",
        usage: {
          inputTokens:
            usage.input_tokens +
            (usage.cache_creation_input_tokens ?? 0) +
            (usage.cache_read_input_tokens ?? 0),
          cachedInputTokens: usage.cache_read_input_tokens ?? 0,
          outputTokens: usage.output_tokens,
        },
      };
    } catch (error) {
      throw toLlmError(error);
    }
  }
}

/**
 * Replay leaves out the thinking it knows is stale, so a drop means that
 * something else changed earlier in the conversation: the system prompt, the
 * tools, a data source's name, or a bug in replay. The answer goes on without
 * that thinking, so only this line shows it.
 */
function logDroppedThinking(message: Anthropic.Beta.BetaMessage) {
  const dropped = (message.input_transformations ?? []).filter(
    (entry) =>
      entry.type === "thinking_dropped" &&
      entry.reason === "prefix_binding_mismatch",
  );
  if (dropped.length === 0) return;

  console.error(
    `Anthropic dropped ${dropped.length} thinking blocks: the conversation before them changed.`,
  );
}

function toAnthropicMessages(message: LlmMessage): BetaMessageParam[] {
  switch (message.role) {
    case "user":
      return [{ role: "user", content: message.text }];

    case "system_note":
      return [{ role: "system", content: message.text }];

    case "assistant": {
      const content = message.parts.flatMap(toAnthropicBlocks);
      return content.length > 0 ? [{ role: "assistant", content }] : [];
    }

    case "tool_results": {
      const content = message.results.map((result): BetaContentBlockParam => ({
        type: "tool_result",
        tool_use_id: result.callId,
        content: result.output,
        is_error: result.isError,
      }));
      return [{ role: "user", content }];
    }
  }
}

function toAnthropicBlocks(part: LlmPart): BetaContentBlockParam[] {
  switch (part.type) {
    // The API rejects empty text blocks, and an empty one carries nothing.
    case "text":
      return part.text === "" ? [] : [{ type: "text", text: part.text }];

    case "tool_call":
      return [
        { type: "tool_use", id: part.id, name: part.name, input: part.input },
      ];

    // Another provider's reasoning means nothing to Claude: skip it.
    case "provider":
      if (part.provider !== provider) return [];
      if (!isContentBlock(part.data)) {
        throw new Error("A stored Anthropic part is not a content block.");
      }
      return [part.data];
  }
}

// Anthropic parts are stored exactly as the API returned them, so checking
// the shape is enough to send one back.
function isContentBlock(data: unknown): data is BetaContentBlockParam {
  return (
    typeof data === "object" &&
    data !== null &&
    "type" in data &&
    typeof data.type === "string"
  );
}

// Eager streaming sends tool input as the model writes it, without the API
// validating it first: the tools validate their own input.
function toAnthropicTool(tool: LlmTool): BetaToolUnion {
  return {
    name: tool.name,
    description: tool.description,
    input_schema: tool.inputSchema,
    eager_input_streaming: true,
  };
}

function toPart(block: BetaContentBlock): LlmPart {
  if (block.type === "text") return { type: "text", text: block.text };
  if (block.type === "tool_use") {
    return {
      type: "tool_call",
      id: block.id,
      name: block.name,
      input: block.input,
    };
  }

  // Thinking, redacted thinking and fallback blocks: kept whole and opaque,
  // because the API checks them byte for byte when they are sent back.
  return { type: "provider", provider, data: block };
}

const stops: Record<string, LlmStop> = {
  end_turn: "end",
  tool_use: "tool_calls",
  max_tokens: "max_tokens",
  // The output reached the end of the context window: cut off, like max_tokens.
  model_context_window_exceeded: "max_tokens",
  refusal: "refused",
};

function toStop(stopReason: string | null): LlmStop {
  return (stopReason && stops[stopReason]) || "other";
}

/**
 * Maps an SDK failure to an `LlmError`. An abort is rethrown as is: it is the
 * caller's own cancellation, not a provider failure. Anything that is not an
 * SDK error is a bug and is rethrown too.
 */
function toLlmError(error: unknown): unknown {
  if (error instanceof APIUserAbortError) return error;
  if (!(error instanceof AnthropicError)) return error;

  const message = error.message;
  if (error instanceof RateLimitError) {
    return new LlmError("rate_limited", message, { cause: error });
  }
  if (
    error instanceof APIConnectionError ||
    error instanceof InternalServerError
  ) {
    return new LlmError("unavailable", message, { cause: error });
  }

  if (error instanceof APIError && isContextTooLong(error)) {
    return new LlmError("context_too_long", message, { cause: error });
  }
  if (error instanceof APIError && error.status !== undefined) {
    const kind = error.status < 500 ? "invalid_request" : "unavailable";
    return new LlmError(kind, message, { cause: error });
  }

  return new LlmError("other", message, { cause: error });
}

// The API has no error type for a prompt over the context window: it answers
// 400 invalid_request_error with "prompt is too long: N tokens > M maximum".
// Matching the text is the only way to tell it from other bad requests; if the
// wording changes, these become "invalid_request" and the answer fails instead
// of being retried with a shorter request. A 413 is a request over the
// size limit, which a conversation reaches only by being far too long.
function isContextTooLong(error: APIError): boolean {
  if (error.status === 413) return true;

  return (
    error.status === 400 &&
    /prompt is too long|context window/i.test(error.message)
  );
}
