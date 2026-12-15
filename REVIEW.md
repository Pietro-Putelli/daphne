# Review rules

What a reviewer, human or agent, should flag in a Daphne change, and what to leave alone. Each section applies only when the change touches its area. Many areas are planned rather than built, so these rules apply from the first change that adds them. `AGENTS.md` still applies in full.

## Source access and citations

Applies to: retrieval, search, answer generation, citations, and anything that reads indexed source text.

- Source text, chunks, titles, and snippets reach a model or a user only after an access check for that reader on that source. The check belongs in the query, such as a join on the reader's grants, not in a filter after the rows are fetched or ranked.
- A cache, an embedding lookup, or a prompt reused across readers must include the access scope in its key.
- A citation names the exact source revision that the answer used. Flag a citation that resolves to the latest revision at render time.
- Source evidence and maintainer-approved guidance stay separate in storage, prompts, and the UI. Flag code that lets unapproved text appear as approved, or that merges the two without a label.
- Source text in logs, metrics, or error messages is a leak.

## Authorization on Route Handlers

Applies to: `src/app/api/**` and server code they call.

- A handler that reads or changes team data checks the session and the team in the handler or the data layer. Middleware or a proxy alone is not enough.
- A role check proves that the caller can do the action somewhere, not that the row is theirs. Put the team or owner filter in the same query as the id.
- Flag a new parameter that defaults to wider access when the caller omits it.

## Untrusted content

Applies to: anything that renders or processes GitHub content, team docs, uploaded files, or model output.

- All of these are untrusted, including model output. Flag `dangerouslySetInnerHTML`, or a Markdown renderer that allows raw HTML, without a sanitizer in front of it.
- A link from a source or from a model goes into `href` or `src` only after `new URL()` parsing and an `http:` or `https:` scheme check. Don't use a regex.
- Serve uploaded bytes with `Content-Disposition: attachment`, or from a separate origin.
- Text from a source goes into a prompt as data. Flag a path where source text can choose tools, widen permissions, or change which sources a request can read.

## Credentials and secrets

Applies to: all server code and configuration.

- `DATABASE_URL`, provider tokens, and OAuth secrets stay on the server. Flag a `NEXT_PUBLIC_` variable that holds one, and a server value passed into a client component.
- A caught error interpolated into an HTTP response, a log line, or a stored status is the usual way a credential leaks. The response gets a generic message; the log gets the error without secrets.
- Flag hardcoded secrets and tokens.

## Outbound requests

Applies to: connectors, webhooks, and any server-side fetch.

- A URL from a user, a source, or a provider response is untrusted. Parse it with `new URL()` and check the scheme and host against what the connector expects.
- Check again after a redirect and on each pagination link. The first check doesn't cover later hops.
- Send a provider token only to that provider's hosts.

## Ingestion and sync

Applies to: jobs that import, update, or delete source content.

- A job that runs twice, or reruns after a crash at any step, ends in the same state. See [principle-make-operations-idempotent](.agents/skills/principle-make-operations-idempotent/SKILL.md).
- A deletion or a permission change at the source reaches the index. Flag a sync that only adds and updates.

## Tests

- Flag an edited test that can no longer fail when the behavior breaks, and a weakened assertion without a stated behavior change.
- Don't ask for new tests unless the change request asked for them. `AGENTS.md` sets this rule.

## Leave alone

- Formatting, lint, type errors, and failing tests. CI catches them.
- Style preferences that no rule in this file or in `AGENTS.md` backs.
