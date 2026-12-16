---
name: coding-style
description: Sets how code is written in Daphne: naming, function size and shape, layout and blank lines, duplication versus abstraction, comments, errors, and testability. Use when writing or refactoring any TypeScript in the repo, when deciding whether to extract a function or shared helper, and when reviewing code quality.
---

# Coding style

Write code that a reader, human or agent, can change correctly after one read. For types, also follow [typescript-best-practices](../typescript-best-practices/SKILL.md). For where code goes, follow [code-organization](../code-organization/SKILL.md). For module design principles and red flags, follow [codebase-design](../codebase-design/SKILL.md).

## Names

- Name a function after its outcome in the product's words: `answerQuestion`, `approveGuidance`, `retireGuidance`, `chunkRevision`. Avoid generic verbs like `process`, `handle`, `manage`, or `do`.
- Use one term per concept across code, database, API, and UI. A "source revision" is never also a "version" or "snapshot".
- Name booleans as questions (`isApproved`, `canRead`) and units in the name (`timeoutMs`, `maxTokens`).
- Spell words out. Short names are fine only for tiny scopes, such as `i` or `row` in a one-line callback.

## Functions

- **Prefer deep functions.** A function should hide real work behind a small, clear signature. A 30–60 line function that reads top to bottom beats five tiny functions the reader must jump between.
- **Extract a function** when the part has its own name in the domain, is reused, or is a pure decision worth testing alone. Don't extract just to shorten a function.
- **No mode flags.** A boolean or enum parameter that switches behavior means two functions. Write `ingestUpload()` and `ingestGitHubRevision()`, not `ingest(src, { isUpload })`.
- **Use an object parameter** once there are three or more arguments, or two of the same type.
- **Return early** on invalid or empty cases instead of nesting.
- **Keep effects visible.** A function that writes to the database, calls a model, or sends a request says so in its name or its async signature. Pure functions stay pure.

## Layout

Prettier owns the mechanics: indentation, the 80-column wrap, quotes, semicolons, and trailing commas. Run `bun run format` and don't hand-format against it. Prettier keeps the blank lines you write, collapsing runs of them to one, but never adds any. Vertical spacing is yours:

- Put one blank line between top-level declarations: functions, types, and groups of related constants.
- Split a function body into paragraphs, one per step: read the input, guard, compute, write, return. Put one blank line between paragraphs and none inside one.
- Put a blank line after a run of early returns, and before and after a multi-line `if`, `for`, or `try` that sits among other statements.
- Put a blank line before the final `return` of a function longer than a few lines.
- A comment that explains a paragraph sits directly above it, with no blank line in between.

Keep each line to one idea:

- Name an intermediate value instead of nesting calls more than two deep or chaining a long expression.
- No nested ternaries. Use an `if` with early returns, or a lookup object.
- Keep nesting to about three levels. Return early or extract a named step instead.
- In a file, put the exported entry point first, then helpers in the order it calls them, with each type next to its first use.

```ts
export async function chunkStoredDocument(key: string) {
  const stored = await getObject(key);
  if (stored === null) return { kind: "not-found" };

  const parsed = parseDocument({ bytes: stored.body, fileName: key });
  if (parsed.kind !== "parsed") return parsed;

  // The tree, not the raw text, so every chunk starts with its heading path.
  const chunks = splitDocument({ tree: parsed.document.content });

  return { kind: "chunked", chunks };
}
```

## Duplication and abstraction

- Copy the second occurrence. Abstract on the third, or sooner when the shared rule has its own name in the domain.
- Before abstracting, look for an existing helper in the owning module and reuse it.
- Delete or inline an abstraction once it grows flags or special cases for each caller. Copy the code back into the callers, then look for the real shared part.
- **Exception:** rules that must never drift get one home from day one: access checks, citation-revision rules, environment parsing, and input schemas.

## Comments

- Comment why, not what: contracts another developer could easily break, non-obvious failure modes, and reasons for a surprising choice. `AGENTS.md` sets this rule.
- Delete comments that restate the code, narrate history ("changed to…"), or mark removed code.
- A TODO names the condition that resolves it, such as "when uploads support PDFs".

## Errors

- Throw at the boundary that can act on the error; don't catch an error only to rethrow or log it.
- Never swallow an error. A `catch` either handles a state that is legitimate, or adds context and rethrows.
- HTTP responses get a generic message. Logs get the error without credentials or source text.
- Model expected failures as return values that callers must handle, such as `{ kind: "not-found" }`. Throw for bugs and broken infrastructure.

## Testability

- Write pure functions for decisions and pass external services in. Such code needs no mocks. See [principle-test-behavior-not-implementation](../principle-test-behavior-not-implementation/SKILL.md).
- Test against the real Postgres instance. Fake only the model, the embedding service, and provider APIs.
- Add tests only when asked, as `AGENTS.md` requires. Still write code so that a test would be easy.

## Before you finish

- [ ] Names use product terms, one term per concept.
- [ ] Function bodies are split into paragraphs by blank lines; no nested ternaries or calls nested more than two deep.
- [ ] No mode flags, one-caller wrappers, or new helpers that duplicate an existing one.
- [ ] Each new abstraction has at least three callers or a domain name.
- [ ] Comments explain contracts and reasons only.
- [ ] No swallowed errors, and no secrets or source text in responses or logs.
- [ ] Decisions are pure; effects are at the edges.
- [ ] `bun run typecheck` and `bun run lint` pass, with no casts or suppressions added to get there (see [typescript-best-practices](../typescript-best-practices/SKILL.md)).

## Basis

This follows Ousterhout (deep modules) where he and Martin disagree on function size, since no strong study favors either length; Metz and Dodds on the wrong abstraction, plus Kapser and Godfrey's finding that some duplication is sound; Evans's ubiquitous language for naming; and `AGENTS.md`.
