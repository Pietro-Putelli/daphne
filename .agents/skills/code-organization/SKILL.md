---
name: code-organization
description: Decides where new code goes in Daphne and how modules may depend on each other. Use before adding a file, function, module, route, or dependency; when asked where something belongs, whether to split or merge code, or whether to add a layer, interface, or package; when adding a timeout, tracing, rate limit, or other behavior around tool or model calls; and when reviewing a change for structure.
---

# Code organization

Group code by what changes together, and hide each decision that is likely to change behind a module's public entry. Everything below follows from that.

## Where code goes

Answer in order and stop at the first match:

1. **Routing or rendering** (a page, a layout, a Route Handler, a server action) goes in `src/app/`. Keep it thin: read and parse the input, call one server function, and map the result to a response. Logic, SQL, and access checks never live here.
2. **A command run from the terminal** (a `bun run` script) goes in `cli/`, and one used only in development goes in `cli/dev/`. Like a Route Handler, it stays thin: parse the arguments, call a module's public entry, print the result. It may read settings through `@/server/env` and close the database connection.
3. **UI used by one route** goes next to that route in a private `_components/` folder. Move it to `src/components/` only when a second route uses it.
4. **Server logic** goes in the domain module that owns the behavior: `src/server/<module>/`. A module is a product area, such as access, sources, retrieval, or guidance. It is not a technical layer.
5. **Shared infrastructure** with no domain behavior, such as `db.ts` and `env.ts`, stays at the root of `src/server/`.
6. **No owner fits.** Add a module only when its first code lands and it has behavior of its own. Otherwise, put the code in the module whose changes would force changes to it.

Never create `utils/`, `common/`, `helpers/`, `services/`, `repositories/`, or `controllers/` folders. They group code by kind, so one feature change spreads across all of them.

## Module rules

- **One public entry.** Each module exports its API by name from `index.ts`, with no `export *`. Code outside the module imports `@/server/<module>`, never a file inside it. Files inside a module import each other freely.
- **Server only.** Only `src/server/` and the commands in `cli/` read `process.env` or touch the database. Once client components exist, start each module's entry with `import "server-only"`, so the build fails if one is bundled for the browser. Until then, leave it out: it has nothing to protect, and it makes scripts run with plain `bun`, such as the ingest worker and seed scripts, fail on import.
- **Dependencies form a one-way graph.** `access` depends on nothing in Daphne. Other modules may call `access`. No import cycles. If two modules need each other, move the shared part down into one of them, or merge them.
- **Access is decided in one place.** Every read of source text goes through the access module's query helpers, so the check happens in SQL before the rows leave the database.

## Isolating business logic

- **Decisions are pure functions.** Ranking, merging, building citations, and guidance status rules take plain data and return plain data. A thin outer function does the database, model, and network calls around them.
- **Exception:** access filtering and other filters that decide which rows exist stay in the SQL query. Never fetch rows into JavaScript to filter them for the sake of purity.
- **Pass in external services; call Postgres directly.** The model, the embedding service, and provider APIs such as GitHub are slow, cost money, give different answers each time, and are likely to be swapped. Give each one a small function type that the caller passes in. Call Postgres through `getDb()` in the module. Tests use a real database, and Postgres won't be swapped, so a repository layer over it is ceremony.
- **Parse at the boundary.** Route Handlers, connectors, and environment reading turn `unknown` input into domain types once. Inside, trust the types. See [principle-boundary-discipline](../principle-boundary-discipline/SKILL.md).

```ts
// Pass the model in; keep Postgres direct.
export type Generate = (prompt: Prompt) => Promise<Draft>;

export async function answerQuestion(
  deps: { generate: Generate },
  input: { reader: Reader; question: Question },
) {
  const chunks = await searchReadableChunks(input); // access filter inside SQL
  const draft = await deps.generate(buildPrompt(input.question, chunks));
  return { draft, citations: toCitations(chunks) }; // pure
}
```

## Middleware

Middleware takes a function or object and returns the same type with one behavior added, so callers don't change. The example is `withTimeout` in `src/server/answers/tools/index.ts`: from `AnswerTool` to `AnswerTool`, applied to every tool in the `answerTools` list.

- **Use it** for a side concern that applies to every tool or every model call: a timeout, tracing, a rate limit, an audit log. Test: without it, the loop would still answer correctly.
- **Where:** wrap tools in the `answerTools` list. Wrap model calls around the `LlmClient` that `llmClientFor` returns.
- **Don't use it** for these:
  - Access checks. They stay in the tools and their SQL, where no one can forget the wrapper.
  - Rules about the whole answer, such as a step or cost limit. They belong in the loop: `runSteps`, or `fitContext`, which decides when the model must answer.
  - Changes to messages or tool results on their way to the model. The stored rows must be exactly what the model saw (`docs/agentic-rag.md`).
- **Keep it plain.** Compose functions directly, as in `withTracing(withTimeout(tool, toolTimeoutMs))`. Don't build a `middleware: []` framework. Add each one only for a present need.

## Splitting the code

### Into modules

- **A module is a bounded context:** an area where each term has one meaning and one model applies. Look for a new module where the language changes. For example, a "source" in connectors is an external system, while in retrieval it is an indexed document at a revision. Settle the terms with [domain-modelling](../domain-modelling/SKILL.md).
- **Prefer fewer, deeper modules.** Start with one module per product area. Split one only when its language or rules diverge, not because it is large.
- **Each module owns its tables.** Other modules read and write them only through the owner's public functions, and refer to its records by ID.
- **Record a module split or merge as an ADR**, as [domain-modelling](../domain-modelling/SKILL.md) describes.

### Inside a module

- **Split files by concept, not by kind.** Use `citations.ts` and `search.ts`, not `types.ts`, `queries.ts`, and `services.ts`. A concept's types, pure rules, and the thin shell around them stay together.
- **Split a file** when it passes about 500 lines, or when its parts never touch each other. This is the god-module rule in [codebase-design](../codebase-design/SKILL.md).

### When to split or merge

- **Split** when different people or kinds of change hit different parts of a file, or when you keep editing one part without the other. For example, the GitHub API client and the chunking rules change for different reasons.
- **Don't split** by line count. Don't split if the new files would always be edited together. Don't add a one-caller wrapper that only forwards; [middleware](#middleware) adds a behavior, so it isn't one.
- **Merge** two modules, or move code, when most changes touch both.
- **Run the deletion test** before adding a module or a file: if deleting it makes complexity vanish instead of spreading to its callers, it was a pass-through. See [codebase-design](../codebase-design/SKILL.md).

## What not to add

Each of these needs a concrete, present reason in the task. "We might need it later" is not a reason.

- An interface with one implementation and no fake in a test.
- A repository or DAO layer over Postgres.
- Use-case classes, a mediator, dependency-injection containers, or factories.
- A new package or workspace. Add one only when it has a separate responsibility, and document it in its README as `AGENTS.md` requires.
- Microservices or a separate deployable.
- Auth that lives only in `proxy.ts`. The proxy can make quick optimistic redirects. The real check belongs in the server module.

## Enforcement

Prefer a check over a written rule. When a rule here is broken twice, propose encoding it as a lint rule. For example, ESLint's built-in `no-restricted-imports` can block `@/server/*/*` and `@/server/db` from `src/app/`. Add `dependency-cruiser` or `eslint-plugin-boundaries` only once there are about eight modules or a second developer.

## Basis

This follows Parnas (information hiding), Beck (coupling as co-change), vertical slices and modular monoliths over layer-first folders (Bogard, Simon Brown, Shopify), the dependency rule from Clean and hexagonal architecture (Martin, Cockburn), and the Next.js data-security guide (`node_modules/next/dist/docs/01-app/02-guides/data-security.md`). Where experts disagree, the choices here favor a solo developer with a new codebase.
