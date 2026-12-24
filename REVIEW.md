# Review rules

Claude writes Daphne's code and one person owns it. `AGENTS.md` and the skills hold the conventions, and `docs/` explains how each part works. This file says what matters in a review.

## What failure looks like

These are Important (Critical or Major in deep-review):

- **It answers from the wrong text:** a result, an answer, or a citation shows text that isn't what the model read, or that is outside the requested data sources.
- **It stays wrong:** a crash leaves data that a rerun doesn't repair.
- **It hides a failure:** bad input or a failed step passes as success.
- **It leaks:** a credential gets out, or source text reaches a log or an error message.
- **It never stops:** a loop, download, retry, or paid call has no limit.
- **It lies:** a comment or a doc says something the code, or the library it describes, doesn't do.
- **It is more complex than it needs to be:** code that nothing needs today, a second way to do what the repo already does, or a break with [code-organization](.agents/skills/code-organization/SKILL.md). Check this on every code change.

Anything else worth fixing is a Nit.

## Evidence

- Give the file and line, what triggers the problem, and the result. A guess from a name is not a finding.
- For complexity, sketch the simpler version. If you can't, drop the finding.
- For new helpers and types, search the repo by behavior, not only by name, and give the file and line of what already does the job.
- A decision recorded in `docs/` is not a finding, unless its reason no longer holds.
- Suggest the smallest fix. Don't add a guard, an option, or a layer without a realistic failure it prevents.

## Skip

- What CI checks: formatting, lint, types, failing tests.
- Requests for new tests. Do flag a deleted test or a weakened assertion.
- Missing backward compatibility, and anything `docs/README.md` lists as out of scope.
- Lockfiles and `dev/sample-docs/`.

## Report

- Start with the count, such as "2 Important, 3 Nits", or say "Nothing to fix".
- List at most five Nits and give the rest as a number.
