import { KNOBS, type SupportedModel } from "@/server/knobs";

/**
 * Gives `model` a context budget of `tokens`, so that a test fills it with a
 * few tool results, and returns what puts the real knobs back.
 *
 * The shares of the budget are fixed too, at the values the docs describe: a
 * test sizes its conversations for them, and tuning a knob must not break it.
 *
 * `KNOBS` is read-only only in its types: this changes it for the whole test
 * process, so always restore it in `afterAll`.
 */
export function setContextBudget(
  model: SupportedModel,
  tokens: number,
): () => void {
  const {
    contextBudgetTokens,
    clearAboveBudgetShare,
    keptBudgetShare,
    minClearBudgetShare,
  } = KNOBS;

  Object.assign(KNOBS, {
    contextBudgetTokens: { ...contextBudgetTokens, [model]: tokens },
    clearAboveBudgetShare: 2 / 3,
    keptBudgetShare: 0.2,
    minClearBudgetShare: 0.15,
  });

  return () => {
    Object.assign(KNOBS, {
      contextBudgetTokens,
      clearAboveBudgetShare,
      keptBudgetShare,
      minClearBudgetShare,
    });
  };
}
