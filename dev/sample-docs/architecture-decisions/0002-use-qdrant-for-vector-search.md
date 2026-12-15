---
title: "ADR 0002: Use Qdrant for vector search"
tags: [adr, search, qdrant]
author: Search team
---

# ADR 0002: Use Qdrant for vector search

- **Status:** Accepted
- **Date:** 2026-04-18

## Context

Semantic search over runbooks and design documents needs a vector index. We
compared three options on a corpus of 2 million chunks:

| Option            | p95 latency | Filtering by tenant  | Operations burden |
| ----------------- | ----------- | -------------------- | ----------------- |
| pgvector (HNSW)   | 180 ms      | SQL `WHERE`          | None (existing)   |
| Qdrant            | 35 ms       | Payload index        | One new service   |
| Managed vector DB | 40 ms       | Namespaces           | Vendor lock-in    |

## Decision

Use Qdrant, self-hosted, one collection per embedding model. Tenants are
separated with a payload field marked `is_tenant`, not with one collection per
tenant.

## Consequences

- Qdrant is a derived store under [ADR 0001](0001-postgres-is-the-source-of-truth.md):
  every point can be rebuilt from Postgres and the original files.
- pgvector stays installed for experiments but is not used in production.
- Changing the embedding model means creating a new collection and re-embedding
  everything into it before switching reads.
