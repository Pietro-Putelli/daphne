import type { LlmMessage, LlmToolResult } from "@/server/llm";
import { finalStepNote, questionText } from "./prompt";
import type { ReplayExchange, ReplayStep } from "./steps";

/**
 * Turns stored exchanges into the messages of the next request: each
 * question, then each step's note (on the forced last step), turn and tool
 * results. `forcedFinalNext` appends the note for the step about to run.
 *
 * Pure, and it must stay so: the same rows must render exactly the same
 * messages on every later request, or the replayed prefix changes and the
 * provider drops its cache and the model's earlier thinking, with no error.
 * Data source names are the one input from outside the rows: renaming a data
 * source changes earlier questions too, which only costs that cache.
 */
export function renderMessages(
  exchanges: ReplayExchange[],
  {
    dataSourceNames,
    forcedFinalNext,
  }: { dataSourceNames: string[]; forcedFinalNext: boolean },
): LlmMessage[] {
  const messages: LlmMessage[] = [];
  for (const exchange of exchanges) {
    messages.push({
      role: "user",
      text: questionText({
        question: exchange.question,
        askedAt: exchange.askedAt,
        dataSourceNames,
      }),
    });

    for (const step of exchange.steps) {
      if (step.forcedFinal) {
        messages.push({ role: "system_note", text: finalStepNote });
      }
      messages.push({ role: "assistant", parts: step.parts });

      const results = toolResults(step);
      if (results.length > 0) {
        messages.push({ role: "tool_results", results });
      }
    }
  }

  if (forcedFinalNext) {
    messages.push({ role: "system_note", text: finalStepNote });
  }
  return messages;
}

/**
 * One result per tool call of the step, in the order of its calls: every
 * provider rejects a call left without a result. A call whose run died
 * before it finished is answered as an error.
 */
function toolResults(step: ReplayStep): LlmToolResult[] {
  const callsById = new Map(step.toolCalls.map((call) => [call.callId, call]));

  return step.parts.flatMap((part) => {
    if (part.type !== "tool_call") return [];

    const call = callsById.get(part.id);
    if (!call || call.output === null) {
      return [
        { callId: part.id, output: "The tool did not finish.", isError: true },
      ];
    }
    return [
      {
        callId: part.id,
        output: call.output,
        isError: call.status === "errored",
      },
    ];
  });
}
