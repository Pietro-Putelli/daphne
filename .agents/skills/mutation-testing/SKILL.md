---
name: mutation-testing
description: Writes or strengthens the tests of a high-stakes Daphne module from its written requirements, then runs Stryker on that module and uses the surviving mutants to improve the tests, in a bounded loop within one turn. Use when asked to write, strengthen, or review tests for a file in the `mutate` list of `stryker.config.mjs`, or when asked for mutation testing, Stryker, a mutation score, or surviving mutants.
---

# Mutation-tested tests

Stryker changes the source one small edit at a time (a mutant) and runs the tests against each. A mutant that the tests don't notice survives. Survivors point at behavior no test pins down, but they don't say what the right behavior is: the requirements do. This loop uses Stryker to find gaps and the requirements to fill them, so the tests never lock in a bug the code has today.

Daphne adds tests only on request (`AGENTS.md`), so use this skill only when the user asked for tests. Follow [tests/AGENTS.md](../../../tests/AGENTS.md) for where a test goes and which helpers to use, and [principle-test-behavior-not-implementation](../principle-test-behavior-not-implementation/SKILL.md) for what a test asserts.

## Rules

1. **Expected values come from a source:** a doc in `docs/`, the ticket, the [Notion brief](https://app.notion.com/p/4212e607b83e80fba604e651e4c254e4), or a doc comment that states a contract. Never from running the code or reading what it returns. When no source states a value, write no test: record a question.
2. **A requirement test that fails is a possible bug.** Keep the expected value, don't change the source to make it pass, and report it with the source line. The user decides whether the code or the doc is wrong.
3. **Every survivor ends in one state:** killed by a new test backed by a source, equivalent (with a one-line argument why no input tells it apart), or a question.
4. **At most three Stryker runs per task:** one baseline, then at most two reruns scoped to the lines you worked on. Stop early when only equivalents and questions remain. Don't chase 100%.
5. **Delete your own dead weight:** a new test that kills no mutant and protects no stated requirement goes. Never delete or weaken an existing test (`REVIEW.md`); report one that looks useless instead.

## Scope

Stryker runs only on files in the `mutate` list of `stryker.config.mjs`: the modules where a wrong value costs the most. For any other file, write the tests from the requirements and skip Stryker.

Within the list, mutate only the files the task is about, and run only the tests that exercise them.

## Loop

1. **Collect the requirements.** Read the module and its docs. List each stated requirement with its source as `path:line`. Note what the docs leave open.
2. **Write the tests from that list.** Each test names the requirement it checks. Cover each limit on both sides and exactly on it (the docs' "1 to 1024" means 0, 1, 1024 and 1025). Before writing a test, name the code change that would make it fail. If only a deliberate change could, such as a constant's value or a message's wording, test the behavior that depends on it instead: not that the limit is 100, but that the 101st name is refused.
3. **Run them** with `make test-one FILE=…`, or `make test-integration` for `tests/integration/`. Apply rule 2 to any failure.
4. **Run the baseline** on the scope, with the tests that exercise it. Integration tests need `bun run test:services` first: a test that fails because a service is down still kills a mutant, and the score is then wrong.

   ```sh
   bun run mutation --mutate src/server/retrieval/search-request.ts \
     --commandRunner.command "bun test tests/server/retrieval/search-request.test.ts tests/app/api/search/route.test.ts"
   ```

   Read the survivors from `reports/mutation/mutation.json`. Don't rerun Stryker to read its output again.

5. **Triage every survivor** (rule 3). Ask in order: is it equivalent? Does a source state the behavior it changes? If yes, write the test from the source; if no, record a question.
6. **Rerun on what you changed,** by line range, with `--mutate <file>:<start>-<end>`. Repeat 5 and 6 within the limit of rule 4.
7. **Prune** (rule 5), then run the module's tests and `bun run format:check` once more.

Stryker's command runner runs every test in the command for every mutant, and any non-zero exit kills a mutant. A killed mutant therefore shows that a test failed, not that an assertion caught the change: when the count looks too good, check a few kills by hand.

## Report

End the turn with:

- **Score:** before and after, with the command that produced each.
- **Tests:** added, deleted (rule 5), and the requirement each new one checks.
- **Possible bugs:** each failing requirement test, the source line, and the code that contradicts it.
- **Questions:** each behavior no source states, with the survivor that raised it.
- **Equivalents:** each, with its one-line argument.
