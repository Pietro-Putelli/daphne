-- One row each time a conversation's oldest questions were summarized to make
-- room. From that request on, every request shows the newest row in place of
-- all questions and answers up to through_message_id. Nothing is deleted:
-- their messages, steps and sources stay.
CREATE TABLE context_summaries (
  id                 bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  conversation_id    bigint NOT NULL REFERENCES conversations (id),
  -- When: the request it was made for, which has no message_steps row yet.
  -- Thinking from before it is no longer sent.
  message_id         bigint NOT NULL REFERENCES messages (id),
  step               integer NOT NULL CHECK (step >= 0),
  -- What: the last answer it stands in for. Requests start after it. An
  -- earlier summary is merged into it.
  through_message_id bigint NOT NULL REFERENCES messages (id),
  -- What the model wrote, or a plain list of the questions.
  text               text NOT NULL,
  created_at         timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX context_summaries_by_conversation
  ON context_summaries (conversation_id, id);
