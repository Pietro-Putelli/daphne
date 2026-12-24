import { afterAll, beforeAll, expect, test } from "bun:test";
import {
  answerQuestion,
  createConversation,
  type AnswerEvent,
} from "@/server/answers";
import { getDb } from "@/server/db";
import type { DataSource } from "@/server/documents";
import type { SupportedModel } from "@/server/knobs";
import { setEnv } from "../../support/env";
import {
  createScratchDataSource,
  removeScratchDataSource,
} from "../../support/scratch";

// Cancelling while the model is writing. A scripted model can't test this: it
// would decide itself what an abort does. So the real provider clients and
// their SDKs run here, against a local server that starts an answer and never
// ends it.

/** The start of each provider's stream, up to the first words of an answer. */
const providers: {
  model: SupportedModel;
  events: { type: string; [field: string]: unknown }[];
}[] = [
  {
    model: "anthropic:claude-opus-5-6",
    events: [
      {
        type: "message_start",
        message: {
          id: "msg_1",
          type: "message",
          role: "assistant",
          model: "claude-opus-5-6",
          content: [],
          stop_reason: null,
          stop_sequence: null,
          usage: { input_tokens: 10, output_tokens: 1 },
        },
      },
      {
        type: "content_block_start",
        index: 0,
        content_block: { type: "text", text: "" },
      },
      {
        type: "content_block_delta",
        index: 0,
        delta: { type: "text_delta", text: "The one with" },
      },
    ],
  },
  {
    model: "openai:gpt-6.2-sol",
    events: [
      {
        type: "response.created",
        sequence_number: 0,
        response: {
          id: "resp_1",
          object: "response",
          status: "in_progress",
          model: "gpt-6.2-sol",
          output: [],
        },
      },
      {
        type: "response.output_item.added",
        sequence_number: 1,
        output_index: 0,
        item: {
          id: "msg_1",
          type: "message",
          role: "assistant",
          status: "in_progress",
          content: [],
        },
      },
      {
        type: "response.content_part.added",
        sequence_number: 2,
        item_id: "msg_1",
        output_index: 0,
        content_index: 0,
        part: { type: "output_text", text: "", annotations: [] },
      },
      {
        type: "response.output_text.delta",
        sequence_number: 3,
        item_id: "msg_1",
        output_index: 0,
        content_index: 0,
        delta: "The one with",
        logprobs: [],
      },
    ],
  },
];

let server: Bun.Server<undefined>;
let ops: DataSource;
/** What the server streams next, set by each test. */
let events: { type: string }[] = [];
let requestsReceived = 0;
let onConnectionClosed = () => {};

const originalEnv = new Map<string, string | undefined>();

function replaceEnv(name: string, value: string) {
  originalEnv.set(name, process.env[name]);
  setEnv(name, value);
}

beforeAll(async () => {
  server = Bun.serve({
    port: 0,
    fetch() {
      requestsReceived++;

      const body = new ReadableStream({
        start(controller) {
          const encoder = new TextEncoder();
          for (const event of events) {
            const text = `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`;
            controller.enqueue(encoder.encode(text));
          }
        },
        cancel: () => onConnectionClosed(),
      });
      return new Response(body, {
        headers: { "content-type": "text/event-stream" },
      });
    },
  });

  replaceEnv("ANTHROPIC_BASE_URL", server.url.origin);
  replaceEnv("ANTHROPIC_API_KEY", "sk-fake-for-tests");
  replaceEnv("OPENAI_BASE_URL", `${server.url.origin}/v1`);
  replaceEnv("OPENAI_API_KEY", "sk-fake-for-tests");

  ops = await createScratchDataSource("ops");
});

afterAll(async () => {
  for (const [name, value] of originalEnv) setEnv(name, value);
  await server.stop(true);
  if (ops) await removeScratchDataSource(ops.name);
});

test.each(providers)(
  "cancelling while $model writes closes its request and saves no answer",
  async (provider) => {
    events = provider.events;
    requestsReceived = 0;
    const connectionClosed = new Promise<void>((resolve) => {
      onConnectionClosed = resolve;
    });

    const controller = new AbortController();
    const received: AnswerEvent[] = [];
    const outcome = await answerQuestion({
      conversation: await createConversation([ops.id]),
      question: "Which replica do we promote?",
      model: provider.model,
      signal: controller.signal,
      onEvent: (event) => {
        received.push(event);
        if (event.type === "text") controller.abort();
      },
    });

    // The text arrived, so the model was writing when it was cancelled.
    expect(received[0]).toEqual({ type: "text", delta: "The one with" });
    if (outcome.kind !== "cancelled") throw new Error(outcome.kind);

    // Without this the provider would keep writing, and charging. A request
    // left open fails the test by its time limit.
    await connectionClosed;
    expect(requestsReceived).toBe(1);

    const [saved] = await getDb()`
      SELECT status, content FROM messages WHERE id = ${outcome.messageId}
    `;
    expect({ ...saved }).toEqual({ status: "cancelled", content: null });
  },
);
