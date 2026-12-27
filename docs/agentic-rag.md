# Agentic RAG

A model answers each question in a loop. Every step replays the whole
conversation from Postgres, makes one model call, runs the tools it asks
for in parallel and saves their results. The loop ends when the model
answers without calling a tool. A last step forces an answer after 32 tool
steps, or sooner when the request is too big and clearing old results would
not free enough. Old text makes way as a conversation grows, so it doesn't run
out of room. The answer cites the passages it used, and each citation points
to a stored copy of exactly what the model read.

## The tools

| Tool                                                      | What it does                                                    | Refs to cite     |
| --------------------------------------------------------- | --------------------------------------------------------------- | ---------------- |
| [`semantic_search`](agentic-rag-tools.md#semantic_search) | finds the chunks closest in meaning to a question               | one per document |
| [`read_document`](agentic-rag-tools.md#read_document)     | reads a document in slices, or only its lines with a given text | one              |
| [`find_documents`](agentic-rag-tools.md#find_documents)   | looks documents up by title, folder or tag                      | none             |
| [`find_tags`](agentic-rag-tools.md#find_tags)             | shows which tags exist, to filter by them                       | none             |
| [`list_folder`](agentic-rag-tools.md#list_folder)         | shows what a folder holds                                       | none             |
| [`open_ref`](agentic-rag-tools.md#open_ref)               | shows again the text of an earlier ref                          | the same one     |

Every tool reads only the data sources of the conversation, and a failure comes
back as a result the model can act on. [Agentic RAG tools](agentic-rag-tools.md)
describes their inputs, outputs and limits.

## Citations

1. **Refs.** Before a step runs its tools, each call reserves 3-character
   refs: `semantic_search` its top-K (one per block it may return),
   `read_document` one, the browsing tools none. Refs come from a fixed
   seeded shuffle of all 46,656 codes and continue where the conversation's
   last ones stopped, so a ref names one passage for the whole conversation.
2. **Sources.** A tool's output and one `sources` row per ref it shows are
   saved in one transaction: the document, the exact revision, and the text
   between `<document …>` and `</document>`.
3. **Citing.** The prompt asks for `:cite[r6u]` or `:cite[r6u,p4b]` right
   after each claim, for text the model can see in a tool result, or for a
   fact that an earlier answer already cites with that ref. When the answer
   succeeds, its refs are saved in order in `message_citations`, each linked
   to a source this answer or an earlier succeeded one saw, or to none.

## Long conversations

Before every model call, `fitContext` estimates the size of the request and
makes room if it is too big. The limits are shares of one budget per model,
all in `src/server/knobs.ts`:

| Limit                                        | Share | OpenAI tokens | Claude tokens |
| -------------------------------------------- | ----- | ------------- | ------------- |
| Budget: the size to keep every request under | 1     | 200,000       | 250,000       |
| A new question over this makes room first    | 2/3   | 133,333       | 166,666       |
| The newest text a clear or a summary keeps   | 1/5   | 40,000        | 50,000        |
| The least a clear must free                  | 15%   | 30,000        | 37,500        |

1. **Clear old tool results.** All but the newest become a short note that
   keeps their refs. The model can repeat a fact it already cited without
   reading the passage again, and `open_ref` brings back the words to quote
   ([example](context-management.md#using-a-cleared-passage-again)):

   ```
   [Removed to save space. You can still cite these refs for facts your earlier answers gave. To quote one, call open_ref with find:]
   r6u | architecture-decisions/0002-use-qdrant-for-vector-search.md | ADR 0002: Use Qdrant for vector search
   ```

2. **Summarize the oldest questions,** when a new question starts and clearing
   would free too little. The model writes the summary, at most about 1,500
   words, and later ones take in the earlier one. It keeps the user's goal,
   each question's conclusion and its citations, so `open_ref` works from it
   too:

   ```
   <conversation_summary>
   The earliest questions of this conversation were replaced by this summary.

   ## Goal
   The user is writing an essay on the weak points of Darwin's argument …

   ## Questions and answers
   1. **What does Darwin say about the fossil record?** … :cite[r6u]

   Passages it cites (to quote one, call open_ref with find):
   r6u | origin-of-species/09-on-the-imperfection-of-the-geological-record.md | …
   </conversation_summary>
   ```

3. **Answer with what is there,** in the middle of an answer that is over the
   whole budget, when clearing would free too little: the next step is the
   forced last one.
4. **Shrink and try once more,** when the provider still rejects a request as
   too long. Every earlier question is replaced by a plain list, without a
   model call, and the answer keeps only its newest step's results. If that
   is still too long, this answer fails and the conversation goes on. The list
   stays: the model no longer sees the earlier answers.

The user never has to do anything. The terminal shows one line when it
happens, such as `cleared old results (16,229 → 9,301 tokens)`, and
`summarizing the oldest questions…` while a summary is being written, which
can take half a minute. `bun run context <uid>` shows what a conversation's
next request holds and every time room was made.

## The data

```
conversations ─< messages: question, answer, question, answer …
                    answer ─< message_steps ─< tool_calls ─< sources
                    answer ─< message_citations >─ sources (or none)
conversations ─< context_edits: what later requests leave out
```

| Table               | One row per                | Key columns                                                                                                                               |
| ------------------- | -------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------- |
| `conversations`     | conversation               | `uid` (public id), `data_source_ids` (fixed at creation)                                                                                  |
| `messages`          | question or answer         | `role`, `content`; an answer's `status` (created, succeeded, failed, cancelled) and `error`                                               |
| `message_steps`     | model call                 | `step`, `forced_final`, `provider`, `model`, `parts` (json, as produced), `stop`, tokens used, cached and estimated                       |
| `tool_calls`        | tool call                  | `call_id`, `tool`, `input`, `status`, `output` (exactly what the model got), `refs_allocated`                                             |
| `sources`           | ref shown in a tool output | `ref`, `document_id`, `revision_id`, `title`, `text`                                                                                      |
| `message_citations` | ref an answer cites        | `position`, `ref` as written, `source_id` (null: nothing backs it)                                                                        |
| `context_edits`     | time room was made         | `message_id` and `step` it was made for, `cleared_through_tool_call_id`, `summary_through_message_id`, `summary`; only the newest applies |

Rows are only appended; an answer and a tool call are each finished once.
Every request's messages are rebuilt from these rows. Making room deletes
nothing: it adds a row that says what later requests leave out.

## Decisions

### The loop runs in the app process

- **Why:** one client and no long runs to survive.
- **Rejected:** _a workflow engine (Temporal), one workflow per answer:_
  retries and resumable runs, at the cost of a new service to run.
- **Cost:** a killed process leaves its answer `created` for good; replay
  ignores it, so the conversation continues.

### Our own model layer

- **Why:** the loop needs one call, "run a turn", and a few hundred lines
  cover two providers while keeping thinking blocks, encrypted reasoning and
  refusal fallbacks visible.
- **Rejected:** _LangChain:_ abstractions the loop doesn't use and its own
  message format in the way. _The Vercel AI SDK:_ its loop and message types
  would decide how thinking and tool results are replayed, the part we must
  control exactly.
- **Cost:** each new provider is an adapter to write and check by hand.

### 32 tool steps, then a forced answer

- **Why:** deliberately high while evaluations measure how many steps
  questions need; a lower cap would hide that number. The forced step still
  sends the tools, with tool choice `"none"`, so the prompt stays cached.
- **Revisit:** about the 95th percentile of steps used, plus headroom.

### 16 chunks per step

- **Why:** parallel searches in one step don't multiply what the model reads.
  Search output has no character cap: top-K bounds it.

### Append-only history, except for saved edits, replayed every step

- **Why:** an unchanged prefix keeps the provider's prompt cache and the
  model's earlier thinking. Anything rendered differently on a later request
  loses both silently, so the system prompt has no date (each question
  carries the day it was asked), tools are sorted, and parts are stored
  exactly as produced. Failed, cancelled and unfinished exchanges are left
  out.
- **The exception:** a clear or a summary changes earlier messages once. It is
  a saved row, so every later request applies it the same way and the prefix
  is stable again.
- **Cost:** each one misses the cache once. The model's thinking from before it
  is no longer sent: Claude ties thinking to the exact messages before it,
  and one rule for every provider is simpler.

### Clear first, summarize later

- **Why:** tool results were 89% of what an answer added in our first
  conversations, and the text stays in `sources`, so clearing loses nothing
  the model can't reopen. A summary costs a model call and loses detail.
- **Why not at every step:** each clear costs the cache and the thinking. So
  room is made when a question starts, and in the middle of an answer only
  over the whole budget.
- **Rejected:** _the providers' own context editing:_ each works differently,
  and neither lets us write the note that keeps the refs. _Asking the user to
  compact:_ they would have to stop for something the app can do.
- **Citing without reopening:** a fact that an earlier answer cited is repeated
  with the same ref, and only a quote needs `open_ref`. When every citation
  needed the passage, one recap reopened five, 148,469 characters.
- **Cost:** a mistake in an earlier answer is repeated unchecked. The citation
  still opens the real passage.

### Sizes are estimated, not counted

- **Why:** the last request's reported size no longer applies after an edit,
  and counting with the provider is one more call per step. Text counts by its
  length, and the model's own turns by the tokens the provider reported.
- **Cost:** the estimate can be wrong, so a request that the provider rejects
  as too long is shrunk and tried once more.

### The newest step's results are never removed

- **Why:** the model asked for them and hasn't answered from them yet.
- **Cost:** one step can go over the budget. In a check with a budget of 20,000
  tokens, the model reopened seven passages at once and sent 46,000. Since then,
  `open_ref` returns at most 8,000 characters a call.
- **Revisit:** if that happens at the real budget, limit what one step's calls
  return together.

### Refs unique in a conversation, reserved before tools run

- **Why:** replay sends old tool results back, so a follow-up can cite an
  earlier ref and must get the same passage. A step's calls run at once, so
  their refs are fixed first; a call keeps its refs even if it errors, so
  none is ever handed out twice.
- **Rejected:** _refs restarting with each answer:_ the same ref would name
  different documents in different answers. _One ref per chunk:_ finer
  pointers, more refs for the model to track.

### Each ref keeps the text the model saw

- **Why:** a citation can be checked after the document changes or is
  deleted.
- **Rejected:** _a pointer only (document id and title):_ a rewritten
  document no longer shows what the answer relied on.

### Gaps are recorded, not hidden

- **Chose:** an invented or malformed ref, or one only a failed or cancelled
  answer saw, is saved with no source, and the answer still succeeds.
- **Why:** the evaluations count these gaps, and answers that cite nothing.
- **Not yet:** checking that a cited passage supports its sentence.
