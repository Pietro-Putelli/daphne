-- Refs given to the call before it ran. Their sum over a conversation is
-- where the next call's refs start, so a ref is never handed out twice, even
-- by a call that errored or used fewer than it was given.
ALTER TABLE tool_calls
  ADD COLUMN refs_allocated integer NOT NULL DEFAULT 0 CHECK (refs_allocated >= 0);

-- One row per ref a tool output used: what the model saw under that ref.
CREATE TABLE sources (
  id              bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  conversation_id bigint NOT NULL REFERENCES conversations (id),
  ref             text NOT NULL CHECK (ref ~ '^[a-z0-9]{3}$'),
  tool_call_id    bigint NOT NULL REFERENCES tool_calls (id),
  data_source_id  bigint NOT NULL REFERENCES data_sources (id),
  document_id     text NOT NULL,
  -- The revision the text was read from. For a search hit during a rewrite
  -- the chunk text may be from either side of it: `text` is the truth.
  revision_id     bigint NOT NULL REFERENCES documents (id),
  title           text NOT NULL,
  -- Exactly the text between the block's <document …> and </document>.
  text            text NOT NULL,
  created_at      timestamptz NOT NULL DEFAULT now(),
  UNIQUE (conversation_id, ref)
);

-- The refs an answer cites, in order of first appearance.
CREATE TABLE message_citations (
  message_id bigint NOT NULL REFERENCES messages (id),
  position   integer NOT NULL CHECK (position >= 0),
  -- As the model wrote it, even if malformed.
  ref        text NOT NULL,
  -- Null: nothing the model was shown backs this ref.
  source_id  bigint REFERENCES sources (id),
  PRIMARY KEY (message_id, position),
  UNIQUE (message_id, ref)
);
