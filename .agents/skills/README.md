# Agent skills

Shared skills for coding agents working on Daphne. Each skill is a directory with a `SKILL.md`. This directory is the only source: `.claude/skills` is a symlink to it so that Claude Code loads the same files. To write or import a skill, follow [create-skill](create-skill/SKILL.md).

Optional third-party skills that a developer installs locally, such as `vercel-react-best-practices` and `web-design-guidelines`, are listed in `.gitignore` and are not committed.

## Skills

| Skill                                                                                             | Use it when                                                                                       |
| ------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------- |
| [code-organization](code-organization/SKILL.md)                                                   | Deciding where new code goes and how modules depend on each other                                 |
| [codebase-design](codebase-design/SKILL.md)                                                       | Designing a module's interface: deep modules, seams, functional core, errors as values, red flags |
| [domain-modelling](domain-modelling/SKILL.md)                                                     | Settling domain terms in `CONTEXT.md`, finding bounded contexts, recording an ADR                 |
| [coding-style](coding-style/SKILL.md)                                                             | Writing or refactoring TypeScript: names, functions, layout, abstraction, comments, errors        |
| [typescript-best-practices](typescript-best-practices/SKILL.md)                                   | Reading or editing `.ts` and `.tsx` files                                                         |
| [principle-type-system-discipline](principle-type-system-discipline/SKILL.md)                     | Designing types and function signatures                                                           |
| [principle-boundary-discipline](principle-boundary-discipline/SKILL.md)                           | Validating input at HTTP, database, environment, and connector boundaries                         |
| [principle-make-operations-idempotent](principle-make-operations-idempotent/SKILL.md)             | Designing ingestion, sync, and other jobs that can crash and rerun                                |
| [principle-test-behavior-not-implementation](principle-test-behavior-not-implementation/SKILL.md) | Writing, changing, or keeping a test                                                              |
| [principle-explain-the-number](principle-explain-the-number/SKILL.md)                             | Reporting a latency, a speedup, or a retrieval or answer-quality eval result                      |
| [plan-tests](plan-tests/SKILL.md)                                                                 | Planning which tests a change needs, proving them, then writing the approved ones                 |
| [blast-radius](blast-radius/SKILL.md)                                                             | Checking what a change could break outside its diff                                               |
| [create-skill](create-skill/SKILL.md)                                                             | Writing, importing, or editing a skill                                                            |

## Provenance

| Skill                                                                                                                                                                                  | Source                                                                                                                                                                                                                                                                                                            | Changes                                                                                                                                                                           |
| -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `typescript-best-practices`, `principle-type-system-discipline`, `principle-boundary-discipline`, `principle-make-operations-idempotent`, `principle-test-behavior-not-implementation` | [cursor/plugins `pstack`](https://github.com/cursor/plugins/tree/main/pstack) at `8589c81`                                                                                                                                                                                                                        | Removed `disable-model-invocation` so agents can load them without an explicit command                                                                                            |
| `principle-explain-the-number`, `blast-radius`                                                                                                                                         | Same                                                                                                                                                                                                                                                                                                              | As above; replaced links to pstack skills that Daphne doesn't include (`benchmark-checklist`, `arena`, `unslop`)                                                                  |
| `codebase-design`, `domain-modelling`                                                                                                                                                  | [martinffx/atelier](https://github.com/martinffx/atelier) at `fe453d1` (`oracle-codebase-design`, `oracle-domain-modelling`)                                                                                                                                                                                      | Renamed; replaced links to atelier skills Daphne doesn't include; dropped `design-it-twice.md`; pointed test stand-ins at Daphne's real Postgres; noted the tests-on-request rule |
| `code-organization`, `coding-style`                                                                                                                                                    | Written for Daphne from published sources: Parnas, Beck, Martin, Cockburn, Ousterhout, Metz, Bogard, Simon Brown, Shopify, and the Next.js data-security guide                                                                                                                                                    | Original text                                                                                                                                                                     |
| `plan-tests`                                                                                                                                                                           | Written for Daphne; naming the break follows `writing-good-tests.md` in [obra/superpowers](https://github.com/obra/superpowers) at `522986d`; the subagents that must prove each finding with a run follow `interrogate` in [cursor/plugins `pstack`](https://github.com/cursor/plugins/tree/main/pstack) 0.15.51 | Original text; adds a plan to approve, expected values from a source, and dropping weak tests                                                                                     |
| `create-skill`                                                                                                                                                                         | Written for Daphne                                                                                                                                                                                                                                                                                                | Original text                                                                                                                                                                     |

[`REVIEW.md`](../../REVIEW.md) is written for Daphne.

### pstack license

```text
MIT License

Copyright (c) 2026 Lauren Tan

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```

### atelier license

```text
MIT License

Copyright (c) 2025 Martin Richards

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```
