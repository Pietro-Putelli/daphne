// Talks to the answer model directly, to check the LLM layer by hand:
//
//   bun run llm "<prompt>"     streams one reply, then prints its parts,
//                              stop reason and token usage
//   bun run llm --tool-test    two turns with a stand-in get_time tool: the
//                              second replays the first turn's parts and the
//                              tool result, as the answer loop will
//
// The model is `KNOBS.answerModel`, unless `--model <provider>:<model>` names
// another: any model, to check one before adding it to `supportedModels`.
// Ctrl-C cancels the request.
import { parseArgs } from "node:util";
import { KNOBS } from "@/server/knobs";
import {
  llmClientFor,
  type LlmClient,
  type LlmMessage,
  type LlmTool,
  type LlmTurn,
} from "@/server/llm";

const { values, positionals } = parseArgs({
  args: Bun.argv.slice(2),
  options: {
    "tool-test": { type: "boolean" },
    model: { type: "string", default: KNOBS.answerModel },
  },
  allowPositionals: true,
});

const isToolTest = values["tool-test"] === true;
if (isToolTest === (positionals.length === 1)) {
  console.error(
    'Usage: bun run llm ("<prompt>" | --tool-test) [--model <provider>:<model>]',
  );
  process.exit(1);
}

let client: LlmClient;
try {
  client = llmClientFor(values.model);
} catch (error) {
  console.error(error instanceof Error ? error.message : error);
  process.exit(1);
}

const controller = new AbortController();
process.on("SIGINT", () => controller.abort());

const system = "You are a helpful assistant. Keep answers short.";

const standInTime = "2026-12-21T09:30:00Z";

const getTimeTool: LlmTool = {
  name: "get_time",
  description: "Returns the current date and time in UTC (ISO 8601).",
  inputSchema: { type: "object", properties: {} },
};

try {
  console.log(`Model: ${client.provider}:${client.model}\n`);

  if (isToolTest) {
    process.exitCode = await runToolTest(client);
  } else {
    const messages: LlmMessage[] = [{ role: "user", text: positionals[0] }];
    printTurn(await streamTurn(client, messages, []));
  }
} catch (error) {
  if (controller.signal.aborted) {
    console.error("\ncancelled");
    process.exitCode = 130;
  } else {
    console.error(error);
    process.exitCode = 1;
  }
}

/** Returns the exit code: 0 when both turns behave as the loop needs. */
async function runToolTest(client: LlmClient): Promise<number> {
  const messages: LlmMessage[] = [
    {
      role: "user",
      text: "What time is it in UTC? Use the get_time tool, then tell me the time.",
    },
  ];

  console.log("── Turn 1");
  const first = await streamTurn(client, messages, [getTimeTool]);
  printTurn(first);

  const calls = first.parts.filter((part) => part.type === "tool_call");
  if (first.stop !== "tool_calls" || calls.length === 0) {
    console.error("\nTurn 1 did not call get_time.");
    return 1;
  }

  messages.push(
    { role: "assistant", parts: first.parts },
    {
      role: "tool_results",
      results: calls.map((call) => ({
        callId: call.id,
        output: standInTime,
        isError: false,
      })),
    },
  );

  console.log("\n── Turn 2 (replays turn 1 and the tool result)");
  const second = await streamTurn(client, messages, [getTimeTool]);
  printTurn(second);

  const answer = textOf(second);
  if (second.stop !== "end" || !answer.includes("09:30")) {
    console.error(`\nTurn 2 did not answer with the stand-in time.`);
    return 1;
  }

  console.log("\nRound trip OK.");
  return 0;
}

async function streamTurn(
  client: LlmClient,
  messages: LlmMessage[],
  tools: LlmTool[],
): Promise<LlmTurn> {
  const turn = await client.runTurn({
    system,
    tools,
    messages,
    toolChoice: "auto",
    signal: controller.signal,
    onTextDelta: (delta) => process.stdout.write(delta),
  });
  process.stdout.write("\n");

  return turn;
}

function printTurn(turn: LlmTurn) {
  console.log("\nparts:");
  for (const part of turn.parts) {
    if (part.type === "text") {
      console.log(`  text (${part.text.length} chars)`);
    } else if (part.type === "tool_call") {
      console.log(
        `  tool_call ${part.name} ${JSON.stringify(part.input)} id=${part.id}`,
      );
    } else {
      console.log(`  provider ${part.provider} ${describeData(part.data)}`);
    }
  }

  console.log(`stop: ${turn.stop} (${turn.rawStop})`);
  console.log(
    `usage: ${turn.usage.inputTokens} in (${turn.usage.cachedInputTokens} cached), ${turn.usage.outputTokens} out`,
  );
}

// Provider parts are opaque; print only their type so thinking isn't dumped.
function describeData(data: unknown): string {
  if (typeof data === "object" && data !== null && "type" in data) {
    return String(data.type);
  }
  return typeof data;
}

function textOf(turn: LlmTurn): string {
  return turn.parts
    .map((part) => (part.type === "text" ? part.text : ""))
    .join("");
}
