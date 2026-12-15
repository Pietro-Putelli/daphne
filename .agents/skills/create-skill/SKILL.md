---
name: create-skill
description: Writes or revises an agent skill in the Daphne repo. Use when asked to create, add, adapt, or edit a skill, to import one from another repo, or when the question is about SKILL.md format or where skills live.
---

# Create a skill

A skill teaches an agent one workflow it can't infer from the code. Every loaded skill shares the context window with the task, so keep it short and specific to Daphne.

## Where it goes

| Location                                        | Use                                                                                                                                |
| ----------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------- |
| `.agents/skills/<name>/`                        | Shared, committed skills. This is the only source.                                                                                 |
| `.claude/skills`                                | A symlink to `.agents/skills` so Claude Code finds the same files. Never put real files here.                                      |
| `.agents/skills/<name>/` listed in `.gitignore` | Optional third-party skills a developer installs locally with `npx skills add`. Their pins live in the ignored `skills-lock.json`. |
| `~/.claude/skills/`, `~/.cursor/skills/`        | Personal skills. Not for team workflows.                                                                                           |

Keep shared skills agent-neutral. Name a harness-specific tool or an MCP server only with a check that it exists and a fallback, such as `gh` or asking the user.

## Before writing

Answer from the repo first and ask the user only what the code can't tell you:

1. **Job:** the one workflow. Split a skill whose steps diverge by trigger.
2. **Trigger:** the words and situations that should load it.
3. **Gap:** what an agent would get wrong without it: a Daphne path, command, contract, or decision. Skip what the model already knows.
4. **Conflicts:** read `AGENTS.md` and `REVIEW.md`. A skill must not contradict them. For example, Daphne adds tests only on request, so a testing skill can't require new tests.

## Format

```markdown
---
name: <dir-name> # lowercase and hyphens, at most 64 characters, same as the directory
description: <third person: what it does, then "Use when ..." with trigger words; at most 1024 characters>
---

# Title

Steps, a checklist, or a template. One default path; an escape hatch only when needed.
```

- Keep `SKILL.md` under about 150 lines. Move long detail to `references/<topic>.md` and link it one level deep.
- Use one term for one concept, repo-relative paths, and forward slashes.
- Ship a script only when it removes error-prone work, and show how to run it.
- Link sibling skills by path, such as `[tdd](../tdd/SKILL.md)`, instead of copying their content.

## Adapting a skill from another repo

1. Check the license. Copy text only under a license that allows it, such as MIT, and add the notice to `.agents/skills/README.md`. Otherwise, write the skill in your own words from the idea.
2. Replace the source repo's paths, commands, packages, and team names with Daphne's. Remove links to skills Daphne doesn't have.
3. Record the source, commit, and changes in the provenance table in `.agents/skills/README.md`.

## Check

- The frontmatter parses, and `name` matches the directory.
- `bun run format:check` passes.
- Load the skill in a fresh session with a request that should trigger it, and confirm the agent picks it.
