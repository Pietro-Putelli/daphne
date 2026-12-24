import { KNOBS } from "@/server/knobs";
import type { LlmProvider } from "@/server/llm";
import { answerSystemPrompt } from "./prompt";
import type { ReplayExchange } from "./steps";
import { answerTools } from "./tools";

// How much of the model's context a conversation takes. Pure: it works from
// loaded rows and never reads the database.

/**
 * About how many of `provider`'s tokens `text` takes. An estimate and not a
 * count, because a count needs a call to the provider.
 */
export function estimateTokens(text: string, provider: LlmProvider): number {
  return Math.ceil(text.length / KNOBS.charactersPerToken[provider]);
}

/**
 * A rough size for the date and data source names that `questionText` adds
 * to each question. The real size varies with the names, but is too small
 * to matter here.
 */
const estimatedQuestionHeaderTokens = 30;

/**
 * About how many input tokens a request replaying `exchanges` to `provider`
 * takes.
 *
 * Text we can read is estimated from its length. The model's own turns can't
 * be: they hold its thinking, which only the provider can decrypt, and the
 * encrypted text's length doesn't follow the thinking's. They count instead
 * as the output tokens the provider reported when it produced them.
 */
export function estimateRequest(
  exchanges: ReplayExchange[],
  provider: LlmProvider,
): number {
  const toolDefinitions = answerTools.map((tool) => tool.definition);

  let tokens =
    estimateTokens(answerSystemPrompt, provider) +
    estimateTokens(JSON.stringify(toolDefinitions), provider);

  for (const exchange of exchanges) {
    tokens +=
      estimatedQuestionHeaderTokens +
      estimateTokens(exchange.question, provider);

    for (const step of exchange.steps) {
      tokens += step.outputTokens;

      for (const call of step.toolCalls) {
        tokens += estimateTokens(call.output ?? "", provider);
      }
    }
  }

  return tokens;
}
