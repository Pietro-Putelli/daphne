# ADR 0003: No workflow engine in v1

- **Status:** Accepted
- **Date:** 2026-05-07

## Context

Ingestion has several slow steps: download, extract text, split, embed and
index. A workflow engine such as Temporal would give retries and visibility,
but it is another service to run and learn.

## Decision

Version 1 uses no workflow engine. Ingestion is a single worker that can be
re-run at any time and always converges on the same state:

- it compares the bucket with Postgres and only processes what changed;
- every write is keyed by a deterministic id, so a retry overwrites instead of
  duplicating;
- a crash at any step is fixed by running the worker again.

## Consequences

- No per-document progress UI until a queue or workflow engine is added.
- The worker must stay idempotent. Code review checks this for every new step.
- Revisit when ingestion takes longer than one hour or needs to fan out across
  machines.
