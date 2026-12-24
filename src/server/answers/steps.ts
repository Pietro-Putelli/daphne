import {
  getDb,
  isRowId,
  parseBoolean,
  parseDate,
  parseInteger,
  parseText,
  rowIdNumber,
} from "@/server/db";
import type { LlmPart, LlmStop } from "@/server/llm";
import {
  parseMessageId,
  type ConversationId,
  type MessageId,
} from "./conversations";
import type { RefSource } from "./sources";
import type { ToolSource } from "./tools";

// The steps of an agent message, as the model produced them, and its tool
// calls. Replay rebuilds every later request from these rows, so they hold
// exactly what the model sent and received: a step's parts in order, and
// each tool result's text as given.

/** The `tool_calls.id` of one tool call. */
export type ToolCallId = number & { readonly __brand: "ToolCallId" };

export type ToolCallStatus = "running" | "succeeded" | "errored";

/**
 * Saves one model call. Call it before running the step's tools: their rows
 * reference the step.
 */
export async function saveStep({
  messageId,
  step,
  forcedFinal,
  provider,
  model,
  parts,
  stop,
  estimatedInputTokens,
  inputTokens,
  cachedInputTokens,
  outputTokens,
}: {
  messageId: MessageId;
  step: number;
  forcedFinal: boolean;
  provider: string;
  model: string;
  parts: LlmPart[];
  stop: LlmStop;
  /** What the request was expected to hold, before the call. */
  estimatedInputTokens: number;
  inputTokens: number;
  cachedInputTokens: number;
  outputTokens: number;
}): Promise<void> {
  // Bound as text, then cast: Bun.SQL JSON-encodes a string bound straight
  // to json, which would store the parts as one JSON string.
  await getDb()`
    INSERT INTO message_steps (
      message_id, step, forced_final, provider, model, parts, stop,
      estimated_input_tokens, input_tokens, cached_input_tokens,
      output_tokens
    ) VALUES (
      ${messageId}, ${step}, ${forcedFinal}, ${provider}, ${model},
      ${JSON.stringify(parts)}::text::json, ${stop},
      ${estimatedInputTokens}, ${inputTokens}, ${cachedInputTokens},
      ${outputTokens}
    )
  `;
}

/**
 * Saves the step's tool calls as `running`, all in one statement, with the
 * number of citation refs each was given. Returns their ids in the order of
 * `calls`.
 */
export async function startToolCalls({
  messageId,
  step,
  calls,
}: {
  messageId: MessageId;
  step: number;
  calls: {
    callId: string;
    tool: string;
    input: unknown;
    refsAllocated: number;
  }[];
}): Promise<ToolCallId[]> {
  if (calls.length === 0) return [];

  const rows = await getDb()`
    INSERT INTO tool_calls
      (message_id, step, call_id, tool, input, status, refs_allocated)
    SELECT ${messageId}, ${step}, call.call_id, call.tool, call.input::json,
      'running', call.refs_allocated
    FROM unnest(
      ${calls.map((call) => call.callId)}::text[],
      ${calls.map((call) => call.tool)}::text[],
      ${calls.map((call) => JSON.stringify(call.input ?? null))}::text[],
      ${calls.map((call) => call.refsAllocated)}::integer[]
    ) AS call(call_id, tool, input, refs_allocated)
    RETURNING id, call_id
  `;

  // RETURNING has no guaranteed order; call ids are unique per message.
  const idsByCallId = new Map<string, ToolCallId>(
    rows.map((row: Record<string, unknown>) => [
      parseText(row.call_id),
      parseToolCallId(row.id),
    ]),
  );
  return calls.map((call) => {
    const id = idsByCallId.get(call.callId);
    if (id === undefined)
      throw new Error(`Tool call ${call.callId} not saved.`);
    return id;
  });
}

/**
 * Finishes a running tool call with exactly the text the model will receive,
 * and saves what each ref in that text points to, in one transaction: a ref
 * the model can see always has its source. Throws if the call is not running
 * any more, or if a ref is already taken in the conversation.
 */
export async function finishToolCall({
  id,
  conversationId,
  status,
  output,
  sources,
}: {
  id: ToolCallId;
  conversationId: ConversationId;
  status: "succeeded" | "errored";
  output: string;
  sources: ToolSource[];
}): Promise<void> {
  await getDb().begin(async (tx) => {
    const updated = await tx`
      UPDATE tool_calls
      SET status = ${status}, output = ${output}, finished_at = now()
      WHERE id = ${id} AND status = 'running'
      RETURNING id
    `;
    if (updated.length === 0) {
      throw new Error(`Tool call ${id} is not running.`);
    }
    if (sources.length === 0) return;

    await tx`
      INSERT INTO sources (conversation_id, ref, tool_call_id, data_source_id,
        document_id, revision_id, title, text)
      SELECT ${conversationId}, source.ref, ${id}, source.data_source_id,
        source.document_id, source.revision_id, source.title, source.text
      FROM unnest(
        ${sources.map((source) => source.ref)}::text[],
        ${sources.map((source) => source.dataSourceId)}::bigint[],
        ${sources.map((source) => source.documentId)}::text[],
        ${sources.map((source) => source.revisionId)}::bigint[],
        ${sources.map((source) => source.title)}::text[],
        ${sources.map((source) => source.text)}::text[]
      ) AS source(ref, data_source_id, document_id, revision_id, title, text)
    `;
  });
}

/** One question and the steps of its answer, as replay needs them. */
export type ReplayExchange = {
  /** The answer's message, which the steps belong to. */
  messageId: MessageId;
  question: string;
  askedAt: Date;
  /** The final text. Null while the answer is being written. */
  answer: string | null;
  steps: ReplayStep[];
};

export type ReplayStep = {
  step: number;
  forcedFinal: boolean;
  /** The provider that produced `parts`. */
  provider: string;
  parts: LlmPart[];
  /** What producing `parts` cost, thinking included. */
  outputTokens: number;
  /** In the order they were saved. */
  toolCalls: ReplayToolCall[];
};

export type ReplayToolCall = {
  id: ToolCallId;
  /** The provider's id, which pairs the result with its call. */
  callId: string;
  tool: string;
  input: unknown;
  status: ToolCallStatus;
  /** Null while the call is running, or if its run died. */
  output: string | null;
  /** What each ref in `output` points to, in the order shown. */
  sources: RefSource[];
};

/**
 * The conversation's exchanges whose answer succeeded, oldest first, plus
 * the exchange of `currentAgentMessageId` (the run in progress) if given.
 *
 * `afterMessageId` leaves out the exchanges up to that answer: pass the last
 * one a summary stands in for. The run in progress is loaded all the same.
 *
 * Failed, cancelled and unfinished exchanges are left out, so a broken answer
 * never reaches the model, on this request or any later one.
 *
 * So are questions asked after the run in progress, from another terminal. A
 * summary made for this run could otherwise cover them, and this run's own
 * answer, being older, would then be missing from every later request.
 */
export async function loadReplayRows(
  conversationId: ConversationId,
  {
    currentAgentMessageId,
    afterMessageId,
  }: { currentAgentMessageId?: MessageId; afterMessageId?: MessageId } = {},
): Promise<ReplayExchange[]> {
  const sql = getDb();

  // Each agent message's question is the user message just before it: the
  // two are inserted together by startExchange.
  const answers = await sql`
    SELECT agent.id, agent.content AS answer, question.content,
      question.created_at
    FROM messages agent
    CROSS JOIN LATERAL (
      SELECT content, created_at FROM messages
      WHERE conversation_id = agent.conversation_id
        AND role = 'user'
        AND id < agent.id
      ORDER BY id DESC
      LIMIT 1
    ) question
    WHERE agent.conversation_id = ${conversationId}
      AND agent.role = 'agent'
      AND (
        (
          agent.status = 'succeeded'
          AND agent.id > ${afterMessageId ?? 0}::bigint
          AND agent.id <= COALESCE(
            ${currentAgentMessageId ?? null}::bigint, agent.id
          )
        )
        OR agent.id = ${currentAgentMessageId ?? null}::bigint
      )
    ORDER BY agent.id
  `;
  if (answers.length === 0) return [];

  const messageIds = answers.map((row: Record<string, unknown>) =>
    rowIdNumber(row.id),
  );
  const [stepRows, toolCallRows, sourceRows] = await Promise.all([
    sql`
      SELECT message_id, step, forced_final, provider, parts, output_tokens
      FROM message_steps
      WHERE message_id = ANY(${messageIds}::bigint[])
      ORDER BY message_id, step
    `,
    sql`
      SELECT id, message_id, step, call_id, tool, input, status, output
      FROM tool_calls
      WHERE message_id = ANY(${messageIds}::bigint[])
      ORDER BY id
    `,
    sql`
      SELECT sources.tool_call_id, sources.ref, sources.document_id,
        sources.title, data_sources.name AS data_source
      FROM sources
      JOIN tool_calls ON tool_calls.id = sources.tool_call_id
      JOIN data_sources ON data_sources.id = sources.data_source_id
      WHERE sources.conversation_id = ${conversationId}
        AND tool_calls.message_id = ANY(${messageIds}::bigint[])
      ORDER BY sources.id
    `,
  ]);

  const stepsByMessage = new Map<number, ReplayStep[]>();
  const stepsByKey = new Map<string, ReplayStep>();
  for (const row of stepRows) {
    const messageId = rowIdNumber(row.message_id);
    const step: ReplayStep = {
      step: parseInteger(row.step),
      forcedFinal: parseBoolean(row.forced_final),
      provider: parseText(row.provider),
      parts: parseParts(row.parts),
      outputTokens: parseInteger(row.output_tokens),
      toolCalls: [],
    };

    const steps = stepsByMessage.get(messageId) ?? [];
    steps.push(step);
    stepsByMessage.set(messageId, steps);
    stepsByKey.set(`${messageId}:${step.step}`, step);
  }

  const callsById = new Map<number, ReplayToolCall>();
  for (const row of toolCallRows) {
    const call: ReplayToolCall = {
      id: parseToolCallId(row.id),
      callId: parseText(row.call_id),
      tool: parseText(row.tool),
      input: row.input,
      status: parseToolCallStatus(row.status),
      output: row.output === null ? null : parseText(row.output),
      sources: [],
    };

    const key = `${rowIdNumber(row.message_id)}:${parseInteger(row.step)}`;
    stepsByKey.get(key)?.toolCalls.push(call);
    callsById.set(call.id, call);
  }

  for (const row of sourceRows) {
    callsById.get(rowIdNumber(row.tool_call_id))?.sources.push({
      ref: parseText(row.ref),
      id: `${parseText(row.data_source)}/${parseText(row.document_id)}`,
      title: parseText(row.title),
    });
  }

  return answers.map((row: Record<string, unknown>) => ({
    messageId: parseMessageId(row.id),
    question: parseText(row.content),
    askedAt: parseDate(row.created_at),
    answer: row.answer === null ? null : parseText(row.answer),
    steps: stepsByMessage.get(rowIdNumber(row.id)) ?? [],
  }));
}

/** What one saved step's request was expected to hold, and what it cost. */
export type StepUsage = {
  messageId: MessageId;
  step: number;
  inputTokens: number;
  /** Null on steps saved before these were measured. */
  measured: {
    estimatedInputTokens: number;
    cachedInputTokens: number;
  } | null;
};

/**
 * Every step saved in the conversation, in order. Unlike replay, it includes
 * the steps of answers that failed or were cancelled: they cost tokens too.
 */
export async function loadStepUsage(
  conversationId: ConversationId,
): Promise<StepUsage[]> {
  const rows = await getDb()`
    SELECT step.message_id, step.step, step.input_tokens,
      step.estimated_input_tokens, step.cached_input_tokens
    FROM message_steps step
    JOIN messages ON messages.id = step.message_id
    WHERE messages.conversation_id = ${conversationId}
    ORDER BY step.message_id, step.step
  `;

  return rows.map((row: Record<string, unknown>) => ({
    messageId: parseMessageId(row.message_id),
    step: parseInteger(row.step),
    inputTokens: parseInteger(row.input_tokens),
    // The two columns were added together, and saveStep sets both.
    measured:
      row.estimated_input_tokens === null
        ? null
        : {
            estimatedInputTokens: parseInteger(row.estimated_input_tokens),
            cachedInputTokens: parseInteger(row.cached_input_tokens),
          },
  }));
}

function parseParts(value: unknown): LlmPart[] {
  if (!Array.isArray(value) || !value.every(isLlmPart)) {
    throw new Error("Expected stored LLM parts.");
  }
  return value;
}

function isLlmPart(value: unknown): value is LlmPart {
  if (typeof value !== "object" || value === null || !("type" in value)) {
    return false;
  }

  if (value.type === "text") {
    return "text" in value && typeof value.text === "string";
  }
  if (value.type === "tool_call") {
    return (
      "id" in value &&
      typeof value.id === "string" &&
      "name" in value &&
      typeof value.name === "string" &&
      "input" in value
    );
  }
  if (value.type === "provider") {
    return (
      "provider" in value &&
      typeof value.provider === "string" &&
      "data" in value
    );
  }
  return false;
}

function parseToolCallStatus(value: unknown): ToolCallStatus {
  if (value === "running" || value === "succeeded" || value === "errored") {
    return value;
  }
  throw new Error(`Unknown tool call status ${String(value)}.`);
}

function isToolCallId(value: number): value is ToolCallId {
  return isRowId(value);
}

export function parseToolCallId(value: unknown): ToolCallId {
  const id = rowIdNumber(value);
  if (!isToolCallId(id)) {
    throw new Error(`Expected a tool call id, got ${String(value)}.`);
  }
  return id;
}
