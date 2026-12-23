import { spyOn } from "bun:test";
import type { LlmTurn, LlmTurnRequest } from "@/server/llm";
import { OpenAiClient } from "@/server/llm/providers/openai";
import { setEnv } from "./env";

/**
 * Replaces the model that answers questions with a script, so a test decides
 * each turn. Everything around the model stays real: the loop, the tools and
 * the stored rows. Use it with `fakeOpenAi`, which sets the API key the
 * client asks for.
 *
 * `script` sets the next turns, one per model call, dropping any left from
 * before; a call beyond them throws, which fails the answer. `takeRequests` returns what the model was
 * sent since its last call. `restore` puts the real client and
 * `ANSWER_MODEL` back.
 */
export function fakeModel(): {
  script(...turns: LlmTurn[]): void;
  takeRequests(): LlmTurnRequest[];
  restore(): void;
} {
  const originalModel = process.env.ANSWER_MODEL;
  setEnv("ANSWER_MODEL", "openai:scripted");

  let queued: LlmTurn[] = [];
  let requests: LlmTurnRequest[] = [];
  const runTurn = spyOn(OpenAiClient.prototype, "runTurn").mockImplementation(
    async (request) => {
      requests.push(request);

      const turn = queued.shift();
      if (!turn) throw new Error("The model was called beyond its script.");
      return turn;
    },
  );

  return {
    script(...turns) {
      queued = turns;
    },
    takeRequests() {
      const taken = requests;
      requests = [];

      return taken;
    },
    restore() {
      runTurn.mockRestore();
      setEnv("ANSWER_MODEL", originalModel);
    },
  };
}

const usage = { inputTokens: 100, cachedInputTokens: 0, outputTokens: 10 };

export type ScriptedCall = { name: string; input: unknown };

/** A turn that calls these tools at once, each with a call id of its own. */
export function toolTurn(...calls: ScriptedCall[]): LlmTurn {
  return {
    parts: calls.map(({ name, input }) => ({
      type: "tool_call",
      id: `call-${crypto.randomUUID()}`,
      name,
      input,
    })),
    stop: "tool_calls",
    rawStop: "tool_calls",
    usage,
  };
}

/** A turn that answers with `text`, which ends the loop. */
export function answerTurn(text: string): LlmTurn {
  return {
    parts: [{ type: "text", text }],
    stop: "end",
    rawStop: "completed",
    usage,
  };
}
