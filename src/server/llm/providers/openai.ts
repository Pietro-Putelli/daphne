import OpenAI, {
  APIConnectionError,
  APIError,
  APIUserAbortError,
  InternalServerError,
  OpenAIError,
  RateLimitError,
} from "openai";
import type {
  FunctionTool,
  Response,
  ResponseInputItem,
  ResponseOutputItem,
  ResponseReasoningItem,
} from "openai/resources/responses/responses";
import { openAiApiKey } from "../../env";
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

const provider = "openai";

/**
 * Calls OpenAI models through the Responses API, statelessly: every request
 * sends the whole conversation, as for every other provider, and nothing is
 * stored at OpenAI (`store: false`). Reasoning therefore comes back encrypted
 * (`reasoning.encrypted_content`) and is replayed from our own rows.
 */
export class OpenAiClient implements LlmClient {
  readonly provider = provider;
  private readonly client = new OpenAI({
    apiKey: openAiApiKey(process.env.OPENAI_API_KEY),
  });

  constructor(readonly model: string) {}

  async runTurn(request: LlmTurnRequest): Promise<LlmTurn> {
    const stream = this.client.responses.stream(
      {
        model: this.model,
        max_output_tokens: KNOBS.maxOutputTokens,
        instructions: request.system,
        input: request.messages.flatMap(toOpenAiItems),
        tools: request.tools.map(toOpenAiTool),
        tool_choice: request.toolChoice,
        reasoning: { effort: KNOBS.answerEffort },
        include: ["reasoning.encrypted_content"],
        store: false,
      },
      { signal: request.signal },
    );

    const { onTextDelta } = request;
    if (onTextDelta) {
      stream.on("response.output_text.delta", (event) =>
        onTextDelta(event.delta),
      );
    }

    let response: Response;
    try {
      response = await stream.finalResponse();
    } catch (error) {
      throw toLlmError(error);
    }

    if (response.status === "failed") throw failedResponseError(response);

    const parts = response.output.flatMap(toParts);
    const usage = response.usage;

    return {
      parts,
      stop: toStop(response, parts),
      rawStop: rawStopOf(response),
      usage: {
        inputTokens: usage?.input_tokens ?? 0,
        cachedInputTokens: usage?.input_tokens_details.cached_tokens ?? 0,
        outputTokens: usage?.output_tokens ?? 0,
      },
    };
  }
}

function toOpenAiItems(message: LlmMessage): ResponseInputItem[] {
  switch (message.role) {
    case "user":
      return [{ role: "user", content: message.text }];

    // "developer" is OpenAI's role for instructions from the application.
    case "system_note":
      return [{ role: "developer", content: message.text }];

    case "assistant":
      return message.parts.flatMap(toOpenAiAssistantItems);

    // The API has no error flag on a tool result, so an error says so in its
    // text. The stored output stays unprefixed for other providers.
    case "tool_results":
      return message.results.map((result) => ({
        type: "function_call_output",
        call_id: result.callId,
        output: result.isError ? `Error: ${result.output}` : result.output,
      }));
  }
}

function toOpenAiAssistantItems(part: LlmPart): ResponseInputItem[] {
  switch (part.type) {
    case "text":
      return part.text === ""
        ? []
        : [{ role: "assistant", content: part.text }];

    case "tool_call":
      return [
        {
          type: "function_call",
          call_id: part.id,
          name: part.name,
          arguments: argumentsOf(part.input),
        },
      ];

    // Another provider's reasoning means nothing to OpenAI models: skip it.
    case "provider":
      if (part.provider !== provider) return [];
      if (!isReasoningItem(part.data)) {
        throw new Error("A stored OpenAI part is not a reasoning item.");
      }
      return [part.data];
  }
}

// `input` is the parsed arguments, or the raw text when the model wrote
// invalid JSON (see `toParts`); either way the model gets back what it wrote.
function argumentsOf(input: unknown): string {
  return typeof input === "string" ? input : JSON.stringify(input);
}

// Reasoning items are stored exactly as the API returned them.
function isReasoningItem(data: unknown): data is ResponseReasoningItem {
  return (
    typeof data === "object" &&
    data !== null &&
    "type" in data &&
    data.type === "reasoning"
  );
}

// Not strict: strict mode requires every property to be listed in `required`,
// which optional tool arguments aren't. The tools validate their own input.
function toOpenAiTool(tool: LlmTool): FunctionTool {
  return {
    type: "function",
    name: tool.name,
    description: tool.description,
    parameters: tool.inputSchema,
    strict: false,
  };
}

function toParts(item: ResponseOutputItem): LlmPart[] {
  if (item.type === "message") {
    return item.content.flatMap((content): LlmPart[] =>
      content.type === "output_text"
        ? [{ type: "text", text: content.text }]
        : [],
    );
  }

  if (item.type === "function_call") {
    return [
      {
        type: "tool_call",
        id: item.call_id,
        name: item.name,
        input: parseArguments(item.arguments),
      },
    ];
  }

  // Kept whole: the encrypted content must go back unchanged.
  if (item.type === "reasoning")
    return [{ type: "provider", provider, data: item }];

  // No hosted tools are enabled, so nothing else should appear.
  return [];
}

// A model can write invalid JSON. Keep the raw text instead of failing the
// turn: the tool rejects it and the model sees why.
function parseArguments(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}

/**
 * The Responses API has no single stop reason: the response is complete or
 * incomplete, a refusal is a content part, and tool calls are output items.
 */
function toStop(response: Response, parts: LlmPart[]): LlmStop {
  if (hasRefusal(response)) return "refused";

  if (response.status === "incomplete") {
    const reason = response.incomplete_details?.reason;
    if (reason === "max_output_tokens") return "max_tokens";
    if (reason === "content_filter") return "refused";
    return "other";
  }

  if (response.status !== "completed") return "other";

  return parts.some((part) => part.type === "tool_call") ? "tool_calls" : "end";
}

function hasRefusal(response: Response): boolean {
  return response.output.some(
    (item) =>
      item.type === "message" &&
      item.content.some((content) => content.type === "refusal"),
  );
}

function rawStopOf(response: Response): string {
  const reason = response.incomplete_details?.reason;
  return reason ? `${response.status}: ${reason}` : String(response.status);
}

/**
 * Maps an SDK failure to an `LlmError`. An abort is rethrown as is: it is the
 * caller's own cancellation, not a provider failure. Anything that is not an
 * SDK error is a bug and is rethrown too.
 */
function toLlmError(error: unknown): unknown {
  if (error instanceof APIUserAbortError) return error;
  if (!(error instanceof OpenAIError)) return error;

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

  // Unlike Anthropic, OpenAI names this error with a code.
  if (error instanceof APIError && error.code === "context_length_exceeded") {
    return new LlmError("context_too_long", message, { cause: error });
  }
  if (error instanceof APIError && error.status !== undefined) {
    const kind = error.status < 500 ? "invalid_request" : "unavailable";
    return new LlmError(kind, message, { cause: error });
  }

  return new LlmError("other", message, { cause: error });
}

// A response can also fail after the stream started; the error is then in
// the response, not an HTTP status.
function failedResponseError(response: Response): LlmError {
  // The SDK's list of codes leaves out "context_length_exceeded".
  const code: string | undefined = response.error?.code;
  const message = response.error?.message ?? "The response failed.";

  if (code === "rate_limit_exceeded")
    return new LlmError("rate_limited", message);
  if (code === "server_error") return new LlmError("unavailable", message);
  if (code === "context_length_exceeded")
    return new LlmError("context_too_long", message);
  return new LlmError("other", message);
}
