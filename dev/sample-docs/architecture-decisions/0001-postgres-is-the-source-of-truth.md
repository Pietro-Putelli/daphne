---
title: "ADR 0001: Postgres is the source of truth"
tags: [adr, storage, postgres]
author: Platform team
---

# ADR 0001: Postgres is the source of truth

- **Status:** Accepted
- **Date:** 2026-03-02
- **Deciders:** Platform team

## Context

The ledger service stores account balances, the search index stores derived
documents, and the cache stores hot reads. When the three disagree, on-call
engineers have had no rule for which one to trust. During the March incident
the cache served a stale balance for forty minutes because nobody knew whether
to flush it or to repair Postgres.

## Decision

Postgres is the only source of truth. Every other store is derived from it and
must be rebuildable from it:

1. The search index is rebuilt with `ledger reindex`.
2. The cache is flushed, never repaired.
3. A write is acknowledged only after the Postgres transaction commits.

## Consequences

- Rebuilding derived stores must stay fast enough to run during an incident.
  The current target is under fifteen minutes for the search index.
- Features that need data Postgres does not hold must add it to Postgres first.
- See [ADR 0003](0003-no-workflow-engine-in-v1.md) for how background jobs keep
  derived stores in step.
