// The values we tune, each with why it has this value and when to change it.
// Not here: secrets and per-machine settings (env.ts), and safety limits such
// as timeouts and file sizes, which stay next to the code they protect.
import type { LlmProvider } from "@/server/llm";

/**
 * The models Daphne can answer with, as `<provider>:<model>`: the newest of
 * each family. Before adding one, run `bun run llm --tool-test --model` with it.
 */
export const supportedModels = [
  "openai:gpt-6.3-astra",
  "openai:gpt-6.2-sol",
  "anthropic:claude-opus-5-6",
] as const;

export type SupportedModel = (typeof supportedModels)[number];

export const KNOBS = {
  // Model

  /** The model that answers. Pick one from `supportedModels`. */
  answerModel: "anthropic:claude-opus-5-6" satisfies SupportedModel,

  /**
   * How hard the model thinks, the same for every model so they compare
   * fairly. A starting guess: raise it if the evals show weak answers.
   */
  answerEffort: "medium",

  /** Thinking and answer together. High, because a cut-off answer fails. */
  maxOutputTokens: 64_000,

  // Context

  /**
   * The size to keep an answer's requests under, in the model's own tokens.
   * Models miss more as requests grow. At 128K, GPT-5.6 Sol scores 92% and
   * Opus 5 91%; at 256K, 84% and 66%. The budgets sit between the two sizes.
   * https://contextarena.ai/?needles=8&models=openai/gpt-5.6-sol%7Cmax,anthropic/claude-opus-5%7Cmax
   *
   * The benchmark's tokens are about the size of OpenAI's. Claude needs about
   * 1.5 times as many for the same text (see `charactersPerToken`), so its 250K
   * is about 165K there.
   *
   * Keep OpenAI's well under 272K: above it, the whole request's input costs
   * twice as much.
   * https://developers.openai.com/api/docs/models/gpt-6.3-astra
   *
   * These are estimates, to be adjusted based on the evals suite. Our own
   * models aren't in the benchmark yet, their relatives ran at max effort, and
   * no Astra was tested, so it borrows Sol's budget.
   */
  contextBudgetTokens: {
    "openai:gpt-6.3-astra": 200_000,
    "openai:gpt-6.2-sol": 200_000,
    "anthropic:claude-opus-5-6": 250_000,
  } satisfies Record<SupportedModel, number>,

  /**
   * When a new question starts and the conversation already fills more than
   * this share of the budget, room is made before answering: old tool results
   * are cleared or, if that frees too little, the oldest questions are
   * summarized. The rest of the budget is room for the searches the answer
   * will make.
   */
  clearAboveBudgetShare: 2 / 3,

  /**
   * The share of the budget that making room keeps as it is: the newest text.
   * A clear keeps this much of the tool results. A summary keeps this much of
   * the questions, with their answers and results. Only a request the provider
   * rejected as too long keeps less (see `shrinkContext`).
   *
   * Higher keeps more evidence at hand for follow-ups. Lower removes more at
   * once, so the next time comes later; each time costs the cache and the
   * model's earlier thinking. A starting guess: 20% of 200K is 40,000 tokens,
   * the results of about eight typical answers. Raise it if the evals show
   * weak follow-ups, or many calls to `open_ref`.
   *
   * Example: a question starts at 140K, 95K of it tool results. The newest 40K
   * of results stay, the older 55K become short notes, and the request drops
   * to about 85K.
   */
  keptBudgetShare: 0.2,

  /**
   * The least share of the budget that a clear must free to be worth what it
   * costs: 15% of 200K is 30,000 tokens, over three steps of searches. When it
   * can't free that much, a new question gets the oldest questions summarized
   * instead, and an answer already under way must finish with what it has. A
   * starting guess.
   *
   * Example: a question starts at 140K. With 95K of tool results, a clear keeps
   * the newest 40K and frees 55K: over 30K, so it clears. With 60K of results
   * it would free only 20K, so the oldest questions are summarized.
   */
  minClearBudgetShare: 0.15,

  /**
   * How much text one token holds, to estimate a request's size without asking
   * the provider. Each provider cuts text into tokens its own way.
   *
   * This is an estimation; the evals are responsible for fixing it. Measured on
   * 44 steps of tool results from our own documents: 3.09 from what Claude Opus
   * 5.5 reported, and 4.64 from o200k, OpenAI's public tokenizer. The
   * providers' own rough figures are 2.5 for Claude and 4 for OpenAI:
   * https://platform.claude.com/docs/en/about-claude/models/overview
   * https://developers.openai.com/api/docs/concepts
   *
   * Whole requests over 8,000 tokens, against the size the provider reported:
   * Claude from 17% under to 8% over (23 steps), GPT-6.2 Sol from 6% under to
   * 10% over (40 steps). `bun run context` shows both sizes for each step.
   */
  charactersPerToken: {
    anthropic: 3,
    openai: 4.6,
  } satisfies Record<LlmProvider, number>,

  // Research

  /**
   * Tool steps before an answer is forced, unless the context budget forces it
   * sooner. High on purpose, to see how many questions need: so far 1 is
   * typical and 6 the most. Later: the 95th percentile plus headroom. The
   * system prompt states it, so changing it makes old conversations lose their
   * cache.
   */
  maxToolSteps: 32,

  /**
   * Chunks one step's searches share: about 8,000 tokens of text, with
   * 512-token chunks. Each search gets an equal part, rounded up, so several
   * can return more in total: 3 searches get 6 each, 18 in all.
   */
  searchChunksPerStep: 16,

  /**
   * The most one `read_document`, `open_ref`, `find_documents` or `list_folder`
   * call returns, footer included. `semantic_search` has no cap of its own:
   * `searchChunksPerStep` bounds it. Try 16,000 first if the evals show the
   * model paging through documents.
   */
  maxToolOutputCharacters: 8_000,

  // Indexing

  /**
   * Chunk size for new data sources, from 64 to 2,048 (the table's check).
   * Existing ones keep their own, and need a `rechunk` to change. A baseline,
   * not measured yet.
   */
  defaultChunkTokens: 512,
} as const;
