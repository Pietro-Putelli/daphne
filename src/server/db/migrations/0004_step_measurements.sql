-- To check the size estimate and the prompt cache by hand: no answer depends
-- on them. Null on steps saved before this.
ALTER TABLE message_steps
  -- What Daphne expected input_tokens to be, before the call.
  ADD COLUMN estimated_input_tokens integer,
  -- The part of input_tokens read from the provider's prompt cache.
  ADD COLUMN cached_input_tokens    integer;
