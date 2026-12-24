import type { LlmMessage, LlmToolResult } from "@/server/llm";
import { isThinkingSent, shownResult } from "./context";
import type { ContextEdits } from "./context-edits";
import { finalStepNote, questionText, summaryBlock } from "./prompt";
import type { ReplayExchange, ReplayStep } from "./steps";

/**
 * Turns stored exchanges into the messages of the next request: each
 * question, then each step's note (on the forced last step), turn and tool
 * results. `forcedFinalNext` appends the note for the step about to run.
 * `edits` says which results show as notes and which thinking is left out. If
 * it has a summary, `exchanges` must start after the last answer that stands
 * in for: load them with `afterMessageId`.
 *
 * Pure, and it must stay so: the same rows, edits included, must render
 * exactly the same messages on every later request, or the replayed prefix
 * changes and the provider drops its cache and the model's earlier thinking,
 * with no error. So an edit is decided and saved before this runs, never here.
 * Data source names are the one input from outside the rows: renaming a data
 * source changes earlier questions too, which only costs that cache.
 */
export function renderMessages(
  exchanges: ReplayExchange[],
  {
    dataSourceNames,
    forcedFinalNext,
    edits,
  }: {
    dataSourceNames: string[];
    forcedFinalNext: boolean;
    edits: ContextEdits;
  },
): LlmMessage[] {
  const messages: LlmMessage[] = [];
  for (const [index, exchange] of exchanges.entries()) {
    const question = questionText({
      question: exchange.question,
      askedAt: exchange.askedAt,
      dataSourceNames,
    });

    // In the same message as the first question: a message of its own would
    // put two user messages in a row.
    const summary = index === 0 ? edits.summary : null;
    messages.push({
      role: "user",
      text: summary ? `${summaryBlock(summary)}\n\n${question}` : question,
    });

    for (const step of exchange.steps) {
      if (step.forcedFinal) {
        messages.push({ role: "system_note", text: finalStepNote });
      }

      const parts = isThinkingSent(exchange.messageId, step.step, edits)
        ? step.parts
        : step.parts.filter((part) => part.type !== "provider");
      messages.push({ role: "assistant", parts });

      const results = toolResults(step, edits);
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
function toolResults(step: ReplayStep, edits: ContextEdits): LlmToolResult[] {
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
        output: shownResult(call, edits),
        isError: call.status === "errored",
      },
    ];
  });
}
