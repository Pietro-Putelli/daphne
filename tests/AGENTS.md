# Working in tests/

Read the root [AGENTS.md](../AGENTS.md) first. This file says where a test goes
and which shared helper to use.

## Where a test goes

- **Unit** (`tests/server/`, `tests/app/`, `tests/cli/`): no services. Stub
  every provider call; `make test-unit` must pass with Docker stopped.
- **Integration** (`tests/integration/`): the real Postgres, Qdrant and Tika of
  `compose.test.yaml`, with S3 and OpenAI faked. Run with
  `make test-integration`, or one file with `make test-one FILE=…`.

## Shared helpers: `tests/support/`

- `env.ts`: `setEnv` sets or clears a variable; restore the original after the
  test.
- `fake-fetch.ts`: `fakeFetch` replaces `fetch` for OpenAI and Tika; a request
  without an answer fails, so nothing reaches a real provider. Integration
  tests pass the test services as `realOrigins`, which still reach the real
  `fetch`.
- `documents.ts`: `documentInput`, a parsed document for `upsertDocument`,
  one section per paragraph, with fixed defaults.
- `fake-openai.ts`: `fakeOpenAi`, deterministic embeddings for integration
  tests, and the texts sent to them.
- `fake-model.ts`: `fakeModel`, a scripted model for tests that ask real
  questions with `answerQuestion`, and the requests it was sent; `toolTurn`
  and `answerTurn` build its turns.
- `knobs.ts`: `setContextBudget`, a small context budget for tests that fill
  it, with the shares at which room is made fixed so that tuning them breaks
  no test.
- `fake-bucket.ts`: `installFakeBucket`, an in-memory S3 bucket for every
  test that ingests or writes documents (each upsert writes a processed
  copy). It uses `mock.module`, so call it once at the top of the file.
- `scratch.ts`: `scratch-it-…` data sources for integration tests and their
  cleanup (`scratchItName`, `createScratchDataSource`,
  `removeScratchDataSource`, which also deletes the conversations over them),
  in Postgres and Qdrant only, and `sampleDocs`, the path of
  `dev/sample-docs/`.

Reuse or extend a helper before writing a new one, and document its contract
in its doc comment. Import fakes in the test files that need them: never
preload them in `bunfig.toml`, where they would replace the real services
for every test. `mock.module` replaces a module for the whole test
process, so a file that uses it must not share the process with a test that
needs the real module. Delete every scratch data source a test creates, even
when the test fails.
