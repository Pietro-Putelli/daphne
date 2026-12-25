---
name: plan-tests
description: Plans the tests for a branch, feature, or module as a short document the user reviews, with each proposed test already proven to catch its bug, then writes the approved tests. Use when asked to plan, propose, write, strengthen, or review tests, to say which tests a change needs, to find what existing tests miss, or to execute an approved test plan. Not for a single test the user has already described.
---

# Plan tests

Two phases with a stop between them: write a plan that the user can judge in a few minutes, then, only after they approve it, write the tests.

A test earns its place by catching a bug that someone would care about. Long, tidy lists hide the tests that don't, so prove each one before you propose it. Daphne adds tests only on request (`AGENTS.md`).

Follow [principle-test-behavior-not-implementation](../principle-test-behavior-not-implementation/SKILL.md) for what a test asserts, and [tests/AGENTS.md](../../../tests/AGENTS.md) for where it goes and which helpers to use.

## Rules

1. **Expected values come from a source:** a doc in `docs/`, the ticket, the user, or a doc comment that states a contract. Never from what the code returns today: that locks in its bugs. When no source states the behavior, ask the user instead of planning a test. Sizes and other setup values may be measured.
2. **A test that fails on today's code is a possible bug.** Keep the expected value and report it. The user decides whether the code or the doc is wrong.
3. **Until the user approves the plan, change nothing in the repo** but the plan's own files in `docs/plans/`.

## Phase 1: the plan

### 1. List what can go wrong

Read the docs, the diff or module, and the tests that already exist. Then list failures, not functions: what could go wrong, what the user or the model would see, and whether anyone would notice. Silent failures matter most: a wrong answer, text from the wrong data source, lost data, a conversation or a job that stays stuck.

Then look for what the docs imply but don't say: two runs at once, a cancel or a crash halfway, a retry, exactly at a limit, empty or huge input, text that looks like our own format. This is the job of the **bug hunter**, a [subagent](#the-two-subagents) that gets the docs and the code but not your list, so that it doesn't repeat your blind spots:

> Find what already fails in `<code>`, judged by `<docs>`. Look for wrong answers, lost data, and work that stays stuck, not for style. At most 8 findings, worst first.

### 2. Prove each test

A new test that passes proves nothing yet: it might pass whatever the code does. So break the code on purpose and see whether the test notices. Do it in a throwaway copy, so that broken code never reaches the user's checkout.

**Make the copy,** from the root of the repo:

```sh
copy=<an empty path outside the repo>
base=$(git stash create)   # the uncommitted edits, or nothing; changes no files
git worktree add --detach "$copy" "${base:-HEAD}"
ln -s "$PWD/node_modules" "$copy/node_modules"
```

Copy new untracked files that the tests need by hand. Tests in `tests/integration/` need `bun run test:services`.

Many agent shells forget variables between calls, and `git -C ""` acts on the real checkout. So set `copy` again in every call that uses it, and write it as `"${copy:?}"`, which stops when it is empty.

**Write each candidate in the copy and run it.** What comes next depends on the result:

- **It passes: break the rule it protects.** Make one small mistake in `src/` that a person could make, such as a dropped condition or `<` for `<=`, and run the test again, together with the existing tests of that code.
  - It fails on the assertion about the bug: proven. Note the break and the failure for the plan.
  - It fails for another reason, such as a crash or a timeout: the break was too big. Try a smaller one.
  - It still passes: it doesn't check the rule. Assert what the user or the model would notice, and try again.
  - An existing test fails too: the new one may be unnecessary.
- **It fails: today's code may have a bug** (rule 2), and that failure is the proof. Make the smallest fix, to show that the test can pass, and save it as `docs/plans/<NN>-<topic>-fix-<test number>.patch` with `git -C "${copy:?}" diff HEAD -- src`.

Undo the break or the fix with `git -C "${copy:?}" restore src` before the next candidate.

Example: a request that is too long must be retried only once. A test counted two model calls, and still passed when the `if` around the retry became a `while`. What matters to the user is that the next question works, so the test now checks that it starts from the shortened conversation.

### 3. Drop the weak ones

Drop a candidate when:

- it still passes with the behavior broken, and a better assertion doesn't change that;
- another test already fails for the same break;
- the bug is rare and does little harm;
- only a deliberate change could make it fail, such as a new value for a constant or new wording.

If more than about 15 are left, look again: some of them are probably weak.

### 4. Attack the tests that are left

Step 2 checks only the breaks you thought of. Save the prototypes:

```sh
git -C "${copy:?}" add -N tests
git -C "${copy:?}" diff HEAD -- tests > docs/plans/<NN>-<topic>-tests.patch
```

Then start the **test breaker**, a second [subagent](#the-two-subagents), with that patch applied in its copy:

> Change `<code>` so that a user or the model is harmed, judged by `<docs>`, while every test in `<test files>` still passes.
>
> - Make one small change at a time, the kind a person could make by mistake.
> - Leave out changes that nobody would notice, such as wording.
> - At most 8 findings, worst first.

Each finding is a missing test: write it, prove it as in step 2, and apply step 3. One round is enough.

### 5. Write the plan and stop

Save the prototypes again if they changed, then remove only the copies this task made, with `git worktree remove --force "${copy:?}"`.

Write `docs/plans/<NN>-<topic>-tests.md`, with the next free number. `docs/plans/` is not committed. Use simple words, explain each term of the code before you use it, and put the worst failure first:

```markdown
# Tests for <topic>

**Status:** awaiting approval. Written <date>, against <the checkout's HEAD>[ and uncommitted changes].

<Two or three sentences: what the code does for the user, and the worst way it can fail.>

## Bugs found

What fails today, in this code or elsewhere: the line in `src/`, what the user sees, and the smallest fix. Or "None". A flaky or useless existing test goes here too.

## Tests

### 1. <What must hold, in words a user would understand>

- **Catches:** <the bug, and what the user would see>
- **Expected from:** <the doc or doc comment, as `file:line`, or what the user said>
- **How:** <unit or integration, the file, the setup and the check, in one or two sentences>
- **Proof:** <what was broken, `file:line`> → <the failure it gave>. Or: fails today → <the failure>, and passes with the fix.

## Dropped

One line each: the test, and why.

## Not covered

What these tests can't catch, such as a bug in a part they fake.

## Questions

Behavior that no source states, with your recommendation.
```

In your reply, link the plan and give only the number of tests, the bugs found and the questions. Then stop, even if you were asked to write the tests: the user has to see the plan first.

## Phase 2: after the user approves

1. Apply the user's changes to the plan. If the code changed since the plan's commit, prove the affected tests again.
2. Run `git apply docs/plans/<NN>-<topic>-tests.patch` and remove what the user rejected. Then clean up the prototypes: names, shared helpers, and [coding-style](../coding-style/SKILL.md).
3. A test for a bug goes in together with its fix, from its fix patch, and only if the user approved the fix.
4. Run the new tests, then the checks in `AGENTS.md`.
5. Report the tests added, the checks you ran, and anything that differs from the plan. Commit only if asked.

Never delete or weaken an existing test (`REVIEW.md`). Report one that looks useless instead.

## The two subagents

Use both for a substantial change. For a small one, or when you can't start subagents, do their two passes yourself with the same briefs.

Add this to each brief, with the commands from step 2 that make a copy:

> - Work only in a copy of your own. Start no subagents.
> - Prove each finding with a run, and report the change or input, the command, its output, and what the source says it should be, as `file:line`.
> - Leave out anything you didn't run. Finding nothing is a valid result.
> - Before you remove your copy with `git worktree remove --force`, save the scripts and patches that prove your findings in `<a folder outside the repo>`, and give their paths.

Tell them which tests already fail or are flaky. Run each finding again yourself, from the saved scripts, before you use it. Drop those that don't reproduce, and merge those with one cause.
