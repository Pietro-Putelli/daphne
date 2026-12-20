# Working in tests/

Read the root [AGENTS.md](../AGENTS.md) first. This file says where a test goes
and which shared helper to use.

## Where a test goes

- **Unit** (`tests/server/`, `tests/app/`): no services. Stub every provider
  call; `make test-unit` must pass with Docker stopped.
- **Integration** (`tests/integration/`): the real Postgres, Qdrant and Tika of
  `compose.test.yaml`, with S3 and OpenAI faked. Run with
  `make test-integration`, or one file with `make test-one FILE=…`.
- **End to end** (`tests/e2e/`): real S3, OpenAI and Tika, opted into with
  `DAPHNE_E2E=1`. Add a step here only for behavior that depends on the real
  provider.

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
- `scratch.ts`: scratch data sources and their cleanup: `scratch-e2e-…` for
  the e2e test, seeded in the real bucket, and `scratch-it-…`
  (`scratchItName`, `createScratchDataSource`, `removeScratchDataSource`)
  for integration tests, in Postgres and Qdrant only.

Reuse or extend a helper before writing a new one, and document its contract
in its doc comment. Import fakes in the test files that need them: never
preload them in `bunfig.toml`, where they would also replace the real
services of the e2e test. `mock.module` replaces a module for the whole test
process, so a file that uses it must not share the process with a test that
needs the real module. Delete every scratch data source a test creates, even
when the test fails.
