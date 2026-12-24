-- One row each time room was made in a conversation's requests. Each row holds
-- everything that requests leave out from then on, so only the newest applies.
-- Nothing is deleted: the messages, steps, results and sources stay.
CREATE TABLE context_edits (
  id                           bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  conversation_id              bigint NOT NULL REFERENCES conversations (id),
  -- When: the request it was made for, which has no message_steps row yet.
  -- Thinking from before it is no longer sent.
  message_id                   bigint NOT NULL REFERENCES messages (id),
  step                         integer NOT NULL CHECK (step >= 0),
  -- Results of tool calls up to this one show as short notes.
  cleared_through_tool_call_id bigint REFERENCES tool_calls (id),
  -- The last answer that `summary` stands in for. Requests start after it.
  summary_through_message_id   bigint REFERENCES messages (id),
  -- What the model wrote, or a plain list of the questions. An earlier summary
  -- is merged into it.
  summary                      text,
  created_at                   timestamptz NOT NULL DEFAULT now(),
  CHECK ((summary IS NULL) = (summary_through_message_id IS NULL))
);

CREATE INDEX context_edits_by_conversation
  ON context_edits (conversation_id, id);
