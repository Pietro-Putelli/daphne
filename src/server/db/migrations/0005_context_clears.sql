-- One row each time old tool results were cleared to make room. From that
-- request on, every request shows the results of the conversation's tool calls
-- up to through_tool_call_id as short notes. The newest row applies. Nothing
-- is deleted: tool_calls.output keeps the full text.
CREATE TABLE context_clears (
  id                   bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  conversation_id      bigint NOT NULL REFERENCES conversations (id),
  -- The request it was made for, which has no message_steps row yet.
  message_id           bigint NOT NULL REFERENCES messages (id),
  step                 integer NOT NULL CHECK (step >= 0),
  through_tool_call_id bigint NOT NULL REFERENCES tool_calls (id),
  -- That request's estimated size, before and after.
  tokens_before        integer NOT NULL,
  tokens_after         integer NOT NULL,
  created_at           timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX context_clears_by_conversation
  ON context_clears (conversation_id, id);
