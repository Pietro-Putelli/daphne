-- A series of questions answered over the same data sources.
CREATE TABLE conversations (
  id              bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  -- Random: the conversation's public id (CLI, later URLs), so row ids never
  -- leave the server.
  uid             text NOT NULL UNIQUE,
  -- Fixed at creation, and stored by id so renaming a data source doesn't
  -- change what a conversation may read. Every tool call is scoped to these.
  data_source_ids bigint[] NOT NULL CHECK (cardinality(data_source_ids) > 0),
  created_at      timestamptz NOT NULL DEFAULT now()
);

-- Questions (role 'user') and answers (role 'agent'), in id order. Each
-- question is followed by its answer, and neither is ever edited.
CREATE TABLE messages (
  id              bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  conversation_id bigint NOT NULL REFERENCES conversations (id),
  role            text NOT NULL CHECK (role IN ('user', 'agent')),
  -- The question, or the final answer once the agent message succeeds.
  content         text,
  -- Agent messages only. 'created' while the run is going; a run that died
  -- leaves it there for good. Replay sends only exchanges whose answer
  -- 'succeeded', so a failed, cancelled or dead run never reaches the model.
  status          text CHECK (status IN ('created', 'succeeded', 'failed', 'cancelled')),
  -- Why an agent message failed, shown to the user: never internal details.
  error           text,
  created_at      timestamptz NOT NULL DEFAULT now(),
  finished_at     timestamptz,
  CHECK ((role = 'user') = (status IS NULL)),
  CHECK (role = 'agent' OR content IS NOT NULL)
);

CREATE INDEX messages_by_conversation ON messages (conversation_id, id);

-- One row per model call of an agent message. Model APIs are stateless: every
-- call sends the whole conversation again. Replay rebuilds it from these rows,
-- so they must reproduce exactly what was received. An altered turn loses the
-- provider's thinking (signed or encrypted) and the prompt cache, with no error.
CREATE TABLE message_steps (
  message_id    bigint NOT NULL REFERENCES messages (id),
  step          integer NOT NULL CHECK (step >= 0),
  -- The step that forced an answer. Replay puts the final-step note before it.
  forced_final  boolean NOT NULL,
  -- Who produced the parts: provider parts (e.g. thinking blocks) are
  -- replayed only to the provider that made them.
  provider      text NOT NULL,
  model         text NOT NULL,
  -- LlmPart[] in the order produced. json, not jsonb: jsonb reorders keys and
  -- drops duplicates, and replay must send back exactly what was received.
  parts         json NOT NULL,
  stop          text NOT NULL
    CHECK (stop IN ('end', 'tool_calls', 'max_tokens', 'refused', 'other')),
  input_tokens  integer NOT NULL,
  output_tokens integer NOT NULL,
  created_at    timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (message_id, step)
);

-- One row per tool call of a step.
CREATE TABLE tool_calls (
  id          bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  message_id  bigint NOT NULL,
  step        integer NOT NULL,
  -- The provider's id for the call: replay pairs each result with its call
  -- by this id.
  call_id     text NOT NULL,
  tool        text NOT NULL,
  input       json NOT NULL,
  -- 'running' until the tool returns; a run that died leaves it there.
  status      text NOT NULL CHECK (status IN ('running', 'succeeded', 'errored')),
  -- Exactly the result text the model received.
  output      text,
  created_at  timestamptz NOT NULL DEFAULT now(),
  finished_at timestamptz,
  FOREIGN KEY (message_id, step) REFERENCES message_steps (message_id, step),
  UNIQUE (message_id, call_id)
);
