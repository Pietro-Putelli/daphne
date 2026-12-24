import { AnthropicClient } from "./providers/anthropic";
import { OpenAiClient } from "./providers/openai";
import type { LlmClient } from "./types";

export {
  LlmError,
  textOf,
  type LlmClient,
  type LlmErrorKind,
  type LlmMessage,
  type LlmPart,
  type LlmProvider,
  type LlmStop,
  type LlmTool,
  type LlmToolResult,
  type LlmTurn,
  type LlmTurnRequest,
} from "./types";

// One entry per adapter in `providers/`. Adding a provider is one file there,
// one line here, and its name in `LlmProvider`.
const clientFactories: Record<string, (model: string) => LlmClient> = {
  anthropic: (model) => new AnthropicClient(model),
  openai: (model) => new OpenAiClient(model),
};

/**
 * The client for a model spec `<provider>:<model>`, such as
 * `openai:gpt-6.2-sol`. The model name is passed to the provider unchanged, so
 * a model the provider doesn't know fails on the first call.
 */
export function llmClientFor(spec: string): LlmClient {
  const separator = spec.indexOf(":");
  const providerName = separator === -1 ? spec : spec.slice(0, separator);
  const model = separator === -1 ? "" : spec.slice(separator + 1);

  const createClient = Object.hasOwn(clientFactories, providerName)
    ? clientFactories[providerName]
    : undefined;
  if (!createClient) {
    const supported = Object.keys(clientFactories).join(", ");
    throw new Error(
      `Unknown model provider "${providerName}". Supported: ${supported}.`,
    );
  }
  if (model === "") throw new Error(`"${spec}" names no model.`);

  return createClient(model);
}
