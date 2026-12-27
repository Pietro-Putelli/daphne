# Context management

How a conversation goes on for as long as the user wants, although a model can
read only so much at once. [Agentic RAG](agentic-rag.md) covers the answer loop
and the citations, and [Agentic RAG tools](agentic-rag-tools.md) the tools.

## 1. The problem and the idea

A model remembers nothing between calls. Every call, a **request**, sends the
whole conversation again, with everything the tools returned. Size is counted
in **tokens**, small pieces of text, and models miss more as requests grow. So
each model has a **budget**, and Daphne makes room before a request exceeds it:

1. **Clear:** old tool results become short notes. A note lists the **refs** of
   the passages it replaces, 3-character codes such as `r6u`. The model can
   still cite them, and the tool `open_ref` returns their text word for word.
2. **Summarize:** if that isn't enough when a question starts, the model writes
   a summary that replaces the oldest questions.
3. **Answer now:** in the middle of an answer, the model must finish with what
   it has.
4. **Shrink:** if the provider still says "too long", a plain list of the
   earlier questions replaces them and their answers, and the call runs once
   more.

Nothing is deleted. A clear, a summary and a shrink each save one row, an
**edit**, that says what later requests leave out.

An answer is a series of **steps**, numbered from 0: one model call each, plus
the tools it asked for. This runs before every step ([fit-context.ts:69]):

```
load the newest edit, and the questions it doesn't replace
estimate the size of the request
   │
step 32? ──────────────────────────────── yes ─► answer now, without tools
   │ no
over the limit? ───────────────────────── no ──► send it
(step 0: 2/3 of the budget; later steps: all of it)
   │ yes
would a clear free at least 15% of the
budget, and end under the limit? ──────── yes ─► clear, save the edit, send
   │ no
   ├─ step 0 ──────► summarize the oldest questions, save the edit, send
   │                 (nothing to summarize, or it fails: send as it is)
   └─ later step ──► answer now, without tools

the provider rejects it as too long ─► shrink, save the edit, call once more
                                       (nothing to remove, or rejected again:
                                       this answer fails)
```

## 2. How room is made, with an example

14 answered questions, Q1 to Q14, about Darwin's _On the Origin of Species_,
recorded on 2026-12-24. The sizes are the recorded ones; the notes show today's
slightly longer wording.

> Q1: "I'm writing an essay on the weak points of Darwin's argument. What does
> he say about the fossil record?"

The first request is 1,181 tokens: the system prompt, the tool definitions and
the question. The model asks for a search (54 more), and the results add 7,010.
The second request is 8,245, under the limit of 20,000, so it is sent as it is.

```
model reads   user         … I'm writing an essay on the weak points of Darwin's argument. …
              assistant    semantic_search {"query":"Darwin On the Origin of Species imperfection of …"}
              tool result  <document ref="r6u" id="origin-of-species/09-on-the-imperfection-…" …> …
saved         no edit; in message_steps: message_id 212, step 1,
              estimated_input_tokens 8245, input_tokens 7559, cached_input_tokens 0
terminal      search  "Darwin On the Origin of Species imperfection of the geological rec…
```

### Clearing old results

A clear turns every result up to one tool call into a note. The newest results
stay: as many as fit in `keptBudgetShare`, and always those of the newest step
([context.ts:223]). Errors stay too, and so do results shorter than their note
([context.ts:159]).

> Q3: "Which difficulty did he think could be fatal to his theory?"

With the searches of Q1 and Q2 in it, the request is 16,229, over the limit of
13,333 (`clearAboveBudgetShare`). Clearing Q1's search frees 6,928, more than the
3,000 required (`minClearBudgetShare`), and leaves 9,301, under the limit.

```
before        <document ref="r6u" …> … (32,245 characters)
after         [Removed to save space. You can still cite these refs for facts your earlier answers gave.
              To quote one, call open_ref with find:]
              r6u | origin-of-species/09-on-the-imperfection-… | On the Origin of Species, Chapter IX: …
saved         context_edits 25: message_id 216, step 0, cleared_through_tool_call_id 198,
              summary_through_message_id null, summary null
terminal      context cleared old results (16,229 → 9,301 tokens)
```

The question, the tool call and the answer stay; only the result changes. A
result without refs of its own, such as a list of documents or a reopened
passage, becomes `[Removed to save space. Run this call again if you need it.]`.

A clear costs the **cache**: providers charge much less for the start of a
request that they have already read, and a clear changes that start. Q2's first
request read 7,005 of its 7,950 reported tokens from the cache, Q3's 0 of 8,499,
and Q3's next one 7,945 again. Any edit also drops the model's earlier
[thinking](#3-the-data-model).

In the middle of an answer the limit is the whole budget, so clears are rarer
there. Q13's second request was 61,621, and a clear took it to 5,774.

### Using a cleared passage again

No limit triggers this. The model decides, and the system prompt tells it how
([prompt.ts:36]):

| The answer needs                    | The model                                                           |
| ----------------------------------- | ------------------------------------------------------------------- |
| A fact that an earlier answer cited | Repeats it with the same ref, without a tool call                   |
| The passage's exact words           | Calls `open_ref` with `find`: about 1,000 characters around a match |
| Something new                       | Searches that document again: new chunks, under new refs            |

The recorded run is older than this rule: the model then reopened a whole passage
before citing it. So the calls below are what the prompt asks for, not yet seen
from a model. What `open_ref` returns is real.

**Repeating a fact.** Q1's result is a note by now, but Q1's answer is still there
word for word:

> Q12: "What was my essay about, and which weak points have we covered so far?"

```
model reads   assistant    … Fossilization is rare, erosion destroys deposits, … :cite[r6u]
model calls   nothing
answer        Missing transitional fossils: fossilization is rare, and erosion destroys deposits. :cite[r6u]
saved         in message_citations: ref r6u, source_id 322, the same as Q1's
```

Clearing never touches `sources`, so the link opens the passage that Q1 cited. In
the recorded run, the model reopened seven passages here, 167,594 characters.

**Quoting.** A quote is copied only from a tool result in view ([prompt.ts:30]):

> Q11: "Quote the exact sentence about the fossil record you cited in your first
> answer."

```
model calls   open_ref {"ref":"r6u","find":"gravest objection"}
tool result   <document ref="r6u" …>
              … Geology assuredly does not reveal any such finely graduated organic chain; and this,
              perhaps, is the most obvious and gravest objection which can be urged against my theory. …
              </document>
              [Matches: 1.]
saved         in tool_calls: tool open_ref, refs_allocated 0
terminal      reopen  r6u · find "gravest objection"
```

That is 1,255 characters; the recorded run got the whole passage, 32,245. The text
is the saved one, so it is exactly what the model read in Q1, and the call gets no
new ref ([citations.ts:42]). Copying from Q1's answer would be wrong: it quotes
"perhaps, the most obvious", without the "is".

`find` matches the words as written, and ignores only case, curly quotes and how
the words are spaced or wrapped ([open-ref.ts:223]). "erosion" finds nothing in
`r6u`, which says "denudation". The result then suggests other words, a search by
meaning, or `open_ref` without `find`, which returns the passage in slices.

**Asking something new.** A cleared passage holds only the chunks that matched an
earlier question, so the model searches the whole chapter again:

> "What does he say wears rock away?"

```
model calls   semantic_search {"query":"How do waves and rivers wear rock away?",
                               "under":"origin-of-species/09-on-the-imperfection-…"}
tool result   up to 16 chunks of that chapter, under a new ref
```

This saves no space, as 16 chunks are about as long as `r6u`, but they are chosen
for the new question.

### Summarizing the oldest questions

> The question after Q12: "What does he say about instincts and slave-making
> ants?"

To answer Q12, the model had reopened seven passages in one step, which
[the rule above](#using-a-cleared-passage-again) now tells it not to do. They are
the newest results, so a clear can't touch them. The request is 49,379, over 13,333
(`clearAboveBudgetShare`). A clear would free 7,083, more than the 3,000 required,
but leave 42,296, still over the limit. So the model writes a summary
([fit-context.ts:216], [fit-context.ts:96]).

The newest questions stay word for word: as many as fit in `keptBudgetShare`, and
always the last answered one, here Q12 ([context.ts:256]). The model writes the
summary from the older questions and answers, without the tool results, and
merges any earlier summary into it ([summary.ts:73]). It goes in front of Q12:

```
before        50 messages
after         6 messages, starting with:
              <conversation_summary>
              The earliest questions of this conversation were replaced by this summary.

              ## Goal
              The user is writing an essay on the weak points of Darwin’s argument in …
              ## Questions and answers
              1. **What does Darwin say about the fossil record?** … :cite[r6u]
              …
              Passages it cites (to quote one, call open_ref with find):
              r6u | origin-of-species/09-on-the-imperfection-… | On the Origin of Species, Chapter IX: …
              …
              </conversation_summary>
saved         context_edits 35: message_id 238, step 0, cleared_through_tool_call_id 208,
              summary_through_message_id 232, summary "## Goal …" (6,835 characters)
terminal      context summarizing the oldest questions…
              context summarized the oldest questions (49,379 → 39,990 tokens)
```

The list of passages isn't saved: it is worked out from the refs in the summary
on every request ([context-edits.ts:69]).

The request is still over the budget, but a new question always goes ahead
([fit-context.ts:95]). This answer failed at the provider; its edit stayed, and
Q13 used the summary.

### Answering with what it has

> Q14: "What was my essay about, and which weak points have we covered so far?"

The model reopens five passages from the summary in one step, again under the old
rule. The next request is 56,280, over the 20,000 of `contextBudgetTokens`. A clear would free only 706,
less than the 3,000 of `minClearBudgetShare`, so this step must be the last
([fit-context.ts:98]). The model can't call tools ([loop.ts:288]) and gets one
more note ([prompt.ts:55]):

```
before        the conversation
after         the same, then: Tools are unavailable for this step and no further step will run. Write
              your final answer now from what you have found. If you found nothing or could not finish,
              say so and explain why.
saved         no edit; in message_steps: message_id 286, step 1, forced_final true,
              estimated_input_tokens 56280, input_tokens 52316, cached_input_tokens 7558
terminal      nothing about it: five lines such as "reopen  r6u", then the answer
```

### Shrinking

No knob triggers a shrink, only the provider's error "too long" ([loop.ts:197]).
It needs no model call. It clears the running answer's results except the newest
step's ([fit-context.ts:133]), and replaces every earlier question with a list of
at most 50. An earlier summary stays in front of the list, without its middle if
it is very long ([summary.ts:111]).

The example has none, so this one comes from conversation
`5f59fef8-2ae1-4fdd-9eb6-43946939919c`, where the error was simulated on a request
of 3,965 tokens.

> "And which of them mentions Temporal? Quote the sentence."

```
before        13 messages
after         1 message:
              <conversation_summary>
              The earliest questions of this conversation were replaced by this summary.

              These questions were removed without a summary. Search again if you need their answers:
              - Read ADR 0001, then ADR 0002, then ADR 0003 with read_document, one call per step. …
              </conversation_summary>

              … And which of them mentions Temporal? Quote the sentence.
saved         context_edits 37: message_id 276, step 0, cleared_through_tool_call_id 225,
              summary_through_message_id 270, summary "These questions were removed …" (208 characters)
terminal      context too long: removed older text (3,965 → 1,888 tokens)
```

## 3. The data model

```
conversations ─< messages ─< message_steps ─< tool_calls ─< sources
       │                       + estimated_input_tokens
       │                       + cached_input_tokens
       │
       └─< context_edits
              ├─ message_id, step ────────────► the request it was made for
              ├─ cleared_through_tool_call_id ► the last tool call shown as a note
              └─ summary_through_message_id ──► the last answer the summary replaces
```

[Agentic RAG](agentic-rag.md#the-data) describes the other tables. **Thinking**
is the reasoning that a model writes before it answers. Later requests send it
back, but only until an edit changes the text before it ([context.ts:142]).

**`context_edits`** has one row each time room was made
([0005_context_edits.sql:4]). Each row repeats everything that is left out, so
only the newest one applies.

| Column                         | What it means                                                          | Example (Q13)           |
| ------------------------------ | ---------------------------------------------------------------------- | ----------------------- |
| `id`                           | The order: the highest one in a conversation applies                   | 39                      |
| `conversation_id`              | The conversation                                                       | 44                      |
| `message_id`                   | The answer being written when room was made                            | 284                     |
| `step`                         | The step of that answer. Thinking from before it is no longer sent     | 1                       |
| `cleared_through_tool_call_id` | Results of this call and all earlier ones show as notes; null: none do | 216                     |
| `summary_through_message_id`   | The last answer that the summary replaces; null: no summary            | 232                     |
| `summary`                      | The model's summary, a shrink's list, or both; null: neither           | "## Goal …"             |
| `created_at`                   | When it was saved                                                      | 2026-12-24 17:55:29 UTC |

**`message_steps`** has two columns that compare the estimate with the real size
and show what the cache saves ([0004_step_measurements.sql:3]). They are null on
older steps.

| Column                   | What it means                                      | Example (Q14, step 1) |
| ------------------------ | -------------------------------------------------- | --------------------- |
| `estimated_input_tokens` | The size Daphne expected before the call           | 56,280                |
| `cached_input_tokens`    | The part of `input_tokens` the provider had cached | 7,558                 |

### How the next request is rebuilt

1. Read the newest edit ([context-edits.ts:53]): row 39.
2. Read the answers after the summary that succeeded, and the new question
   ([steps.ts:246]): 234, 284 and 286. Failed ones are skipped.
3. Read their steps, tool calls and sources ([steps.ts:263]).
4. Look up the refs that the summary cites ([sources.ts:174]).
5. Turn the rows into messages ([replay.ts:20]), here 16 before the new question.

| From              | The request holds                                                                          |
| ----------------- | ------------------------------------------------------------------------------------------ |
| Row 39, `summary` | The summary and its list of passages, in front of Q12                                      |
| Answer 234 (Q12)  | The question, seven calls, seven notes (up to call 216), the "answer now" note, the answer |
| Answer 284 (Q13)  | The question, two reads in full, the answer                                                |
| Answer 286 (Q14)  | The question, five reopened passages in full, the "answer now" note, the answer            |

`bun run conversation <uid>` prints this request, and `bun run context <uid>` its
size and every edit.

## 4. The knobs

All in `src/server/knobs.ts`. Most values are first estimates, to be tuned with
evaluations.

### Making room

**`contextBudgetTokens`**: 200,000 for OpenAI, 250,000 for Claude ([knobs.ts:53])

- The size to keep every request under. The next three are shares of it.
- **Why:** related models still do well in a benchmark at 128K and miss more at
  256K. Claude's is higher because it needs more tokens for the same text.
  OpenAI's also stays under 272K, where its input price doubles. Both are
  estimates, to be adjusted based on the evals suite.
- **Raise:** more evidence stays in view and room is made less often, but
  requests cost more and the model misses more. **Lower:** the opposite.
- **Example:** with a budget of 20,000, room is made 12 times.

**`clearAboveBudgetShare`**: 2/3 ([knobs.ts:66])

- The limit when a question starts.
- **Why:** the last third is room for the searches the answer will make.
- **Raise:** fewer clears, but answers run out of room halfway more often.
  **Lower:** more room for each answer, but the cache is lost more often.
- **Example:** Q3 is cleared at 16,229, over 13,333.

**`keptBudgetShare`**: 0.2 ([knobs.ts:84])

- The newest text that a clear or a summary leaves alone.
- **Why:** the results of about eight typical answers.
- **Raise:** better follow-ups, with fewer repeated searches and calls to
  `open_ref`, but each clear frees less, so the next comes sooner. **Lower:** the
  opposite.
- **Example:** 4,000 is less than Q2's search (7,196), so only the newest step
  stays.

**`minClearBudgetShare`**: 0.15 ([knobs.ts:97])

- The least a clear must free.
- **Why:** each clear costs the cache, so a small one isn't worth it.
- **Raise:** fewer small clears, but more summaries and forced answers.
  **Lower:** more clears that cost the cache and free little.
- **Example:** Q3's clear frees 6,928. Q14's would free 706, so it isn't made.

**`charactersPerToken`**: 3 for Claude, 4.6 for OpenAI ([knobs.ts:114])

- Turns the length of a text into tokens, to estimate a request's size.
- **Why:** measured on tool results from our own documents.
- **Raise:** sizes look smaller, so room is made too late and "too long" gets
  more likely. **Lower:** room is made too early.
- **Example:** Q1's second request is estimated at 8,245 and reported at 7,559.

### The model

**`supportedModels`**: GPT-6.3 Astra, GPT-6.2 Sol and Claude Opus 5.6
([knobs.ts:10])

- The models that `answerModel` can be. Each needs a budget ([knobs.ts:57]).
- **Why:** the newest of each family.
- **Add one:** run `bun run llm --tool-test --model` with it first.
- **Example:** GPT-6.2 Sol and Claude Opus 5.6 share one conversation.

**`answerModel`**: `anthropic:claude-opus-5-6` ([knobs.ts:22])

- Writes the answers and the summaries ([fit-context.ts:35]).
- **Why:** not recorded.
- **Change it:** the budget and the token size change too, and thinking from the
  other provider is no longer sent ([context.ts:98]).
- **Example:** Q13's second request is 61,621 tokens for Claude; for OpenAI the
  same text is 40,136.

**`answerEffort`**: `medium` ([knobs.ts:28])

- How hard the model thinks.
- **Why:** a first guess, the same for every model so that they compare fairly.
- **Raise:** maybe better answers, but slower and dearer, with more thinking to
  send back. **Lower:** the opposite.
- **Example:** only one step from Q1 to Q12 has saved thinking.

**`maxOutputTokens`**: 64,000 ([knobs.ts:31])

- The most a model writes in one call, thinking included.
- **Why:** high, because an answer that is cut off fails ([loop.ts:334]).
- **Raise:** a call that goes wrong costs more. **Lower:** more answers fail.
- **Example:** the longest step of an answer is 796 tokens.

### Research and indexing

**`maxToolSteps`**: 32 ([knobs.ts:128])

- The most tool steps before the model must answer.
- **Why:** high on purpose, to see how many steps questions need.
- **Raise:** room for harder questions. **Lower:** cheaper, but hard questions
  end early. Either way, old conversations lose their cache once, because the
  system prompt states the number.
- **Example:** no answer uses more than 2.

**`searchChunksPerStep`**: 16 ([knobs.ts:135])

- The **chunks**, pieces of a document, that one step's searches share.
- **Why:** about 8,000 tokens a step. Shares are rounded up, so three searches
  get 6 each, 18 in all.
- **Raise:** more evidence per step, but the budget fills sooner. **Lower:** the
  opposite, and more searches.
- **Example:** Q1's search gets all 16. Q10's two searches get 8 each.

**`maxToolOutputCharacters`**: 8,000 ([knobs.ts:143])

- The most that one `read_document`, `open_ref`, `find_documents` or
  `list_folder` returns. `semantic_search` has no such limit.
- **Why:** not recorded. If the model often pages through documents, try 16,000
  first.
- **Raise:** fewer calls to read a document or a passage, but bigger steps.
  **Lower:** the opposite.
- **Example:** `r6u` has 32,006 characters. Without `find`, `open_ref` returns the
  first 7,167, up to the end of a line, and says where to continue.

**`defaultChunkTokens`**: 512 ([knobs.ts:152])

- The chunk size of new data sources. Existing ones keep theirs.
- **Why:** small enough that a chunk stays about one topic, big enough for a full
  procedure step ([Ingestion](ingestion.md#512-tokens-by-default-stored-per-data-source)).
- **Raise:** each hit brings more context, but is less precise and makes bigger
  steps. **Lower:** the opposite.
- **Example:** `origin-of-species` uses 512.

## 5. The rules that must never break

- **The same rows always give the same messages.** Otherwise the cache and the
  thinking are lost. `renderMessages` only reads the rows it is given
  ([replay.ts:13]); an edit is saved and read back before it is sent
  ([fit-context.ts:178]); a question shows the day it was asked
  ([prompt.ts:86]). What isn't in the rows does change old requests: the prompt,
  the tools, a note's wording and the names of data sources ([replay.ts:17]).
- **Nothing is deleted.** Making room is one `INSERT` ([context-edits.ts:98]).
  Notes are made while the request is built, and the full text stays in
  `tool_calls` ([context.ts:159]).
- **The user never has to make room.** A question goes ahead even when no room
  can be made ([fit-context.ts:95]), and a failed summary is logged and skipped
  ([fit-context.ts:271]). When "too long" comes back after the retry, only that
  answer fails ([loop.ts:201]).
- **A ref means the same passage for the whole conversation.** New refs start
  after those already given ([sources.ts:28]), the database refuses the same ref
  twice ([0003_citations.sql:22]), and `open_ref` reads the text saved with it
  ([sources.ts:121]).
- **`open_ref` never shows another conversation's text.** It looks only in this
  conversation ([sources.ts:137]) and in its data sources ([open-ref.ts:82]).
- **The results the model is about to read always stay.** A clear never touches
  the newest step ([context.ts:223]), and a shrink keeps the newest step of the
  running answer ([fit-context.ts:133]). Overlapping answers can break this rule.
- **Old thinking is not sent after an edit.** It is left out of the messages
  ([replay.ts:50]) and of the estimate ([context.ts:99]). Overlapping answers can
  break this rule too: "old" goes by the order of the answers, not by time
  ([context.ts:142]).
- **Text can't leave the block that holds it.** Where a document, a question, an
  answer or a summary holds the tag of its own block, `<` becomes `‹`
  ([format.ts:31]).

<!-- links -->

[0003_citations.sql:22]: ../src/server/db/migrations/0003_citations.sql#L22
[0004_step_measurements.sql:3]: ../src/server/db/migrations/0004_step_measurements.sql#L3
[0005_context_edits.sql:4]: ../src/server/db/migrations/0005_context_edits.sql#L4
[citations.ts:42]: ../src/server/answers/citations.ts#L42
[context-edits.ts:53]: ../src/server/answers/context-edits.ts#L53
[context-edits.ts:69]: ../src/server/answers/context-edits.ts#L69
[context-edits.ts:98]: ../src/server/answers/context-edits.ts#L98
[context.ts:98]: ../src/server/answers/context.ts#L98
[context.ts:99]: ../src/server/answers/context.ts#L99
[context.ts:142]: ../src/server/answers/context.ts#L142
[context.ts:159]: ../src/server/answers/context.ts#L159
[context.ts:223]: ../src/server/answers/context.ts#L223
[context.ts:256]: ../src/server/answers/context.ts#L256
[fit-context.ts:35]: ../src/server/answers/fit-context.ts#L35
[fit-context.ts:69]: ../src/server/answers/fit-context.ts#L69
[fit-context.ts:95]: ../src/server/answers/fit-context.ts#L95
[fit-context.ts:96]: ../src/server/answers/fit-context.ts#L96
[fit-context.ts:98]: ../src/server/answers/fit-context.ts#L98
[fit-context.ts:133]: ../src/server/answers/fit-context.ts#L133
[fit-context.ts:178]: ../src/server/answers/fit-context.ts#L178
[fit-context.ts:216]: ../src/server/answers/fit-context.ts#L216
[fit-context.ts:271]: ../src/server/answers/fit-context.ts#L271
[format.ts:31]: ../src/server/answers/tools/format.ts#L31
[knobs.ts:10]: ../src/server/knobs.ts#L10
[knobs.ts:22]: ../src/server/knobs.ts#L22
[knobs.ts:28]: ../src/server/knobs.ts#L28
[knobs.ts:31]: ../src/server/knobs.ts#L31
[knobs.ts:53]: ../src/server/knobs.ts#L53
[knobs.ts:57]: ../src/server/knobs.ts#L57
[knobs.ts:66]: ../src/server/knobs.ts#L66
[knobs.ts:84]: ../src/server/knobs.ts#L84
[knobs.ts:97]: ../src/server/knobs.ts#L97
[knobs.ts:114]: ../src/server/knobs.ts#L114
[knobs.ts:128]: ../src/server/knobs.ts#L128
[knobs.ts:135]: ../src/server/knobs.ts#L135
[knobs.ts:143]: ../src/server/knobs.ts#L143
[knobs.ts:152]: ../src/server/knobs.ts#L152
[loop.ts:197]: ../src/server/answers/loop.ts#L197
[loop.ts:201]: ../src/server/answers/loop.ts#L201
[loop.ts:288]: ../src/server/answers/loop.ts#L288
[loop.ts:334]: ../src/server/answers/loop.ts#L334
[open-ref.ts:82]: ../src/server/answers/tools/open-ref.ts#L82
[open-ref.ts:223]: ../src/server/answers/tools/open-ref.ts#L223
[prompt.ts:30]: ../src/server/answers/prompt.ts#L30
[prompt.ts:36]: ../src/server/answers/prompt.ts#L36
[prompt.ts:55]: ../src/server/answers/prompt.ts#L55
[prompt.ts:86]: ../src/server/answers/prompt.ts#L86
[replay.ts:13]: ../src/server/answers/replay.ts#L13
[replay.ts:17]: ../src/server/answers/replay.ts#L17
[replay.ts:20]: ../src/server/answers/replay.ts#L20
[replay.ts:50]: ../src/server/answers/replay.ts#L50
[sources.ts:28]: ../src/server/answers/sources.ts#L28
[sources.ts:121]: ../src/server/answers/sources.ts#L121
[sources.ts:137]: ../src/server/answers/sources.ts#L137
[sources.ts:174]: ../src/server/answers/sources.ts#L174
[steps.ts:246]: ../src/server/answers/steps.ts#L246
[steps.ts:263]: ../src/server/answers/steps.ts#L263
[summary.ts:73]: ../src/server/answers/summary.ts#L73
[summary.ts:111]: ../src/server/answers/summary.ts#L111
