# Answers

`bun run ask` answers a question from the team's documents. An agent loop
searches and reads them over several steps, then writes an answer that names
the documents it relied on. Questions belong to conversations, so a follow-up
builds on what was already found.

**Code:** `src/server/answers/` (`loop.ts`, `replay.ts`, `prompt.ts`,
`conversations.ts`, `steps.ts`, `ids.ts`, `tools/`), `src/server/llm/`,
`cli/ask.ts`, `cli/chat.ts`, and the debug commands `cli/dev/llm.ts`,
`cli/dev/tool.ts`, `cli/dev/conversation.ts`.

```sh
bun run ask "Why did we choose Qdrant?" --data-source architecture-decisions
bun run ask "What does it depend on?" --conversation <uid>
```

The answer streams to stdout. Tool calls, the run's steps, tokens and
seconds, and the `--conversation` to continue with go to stderr. Ctrl-C
cancels the answer.

## Try it

```sh
make dev-data                                    # once: upload and ingest the sample docs
make chat                                        # every data source
make chat DATA_SOURCES="architecture-decisions"  # or only some
```

`make chat` starts the dev services, then opens a prompt in a new
conversation, answered by `ANSWER_MODEL` (Anthropic's Claude Opus unless set).
Each question goes into that conversation; the answer renders as Markdown one block at a
time, with each tool call on a dim line and the steps, tokens (with those read
from the prompt cache) and seconds after it. Ctrl-C cancels an answer and returns to the prompt; Ctrl-C or
Ctrl-D at an empty prompt quits. `bun run ask` stays the one-shot command,
for scripts and the evaluations.

## How a run works

```
question → save it and an agent message (status: created)
  → step 0 … 32:
      messages = earlier succeeded exchanges + this one so far   (read back from Postgres)
      turn     = one model call (tools always sent; tool choice "none" on step 32)
      save the step
      no tool call → the turn's text is the answer → succeeded
      tool calls   → run them at once → save each result → next step
```

Every step and tool result is saved before the next step reads it back, so
what the model saw is exactly what the rows hold.

## Decisions

### The loop runs in the app process

- **Chose:** `answerQuestion` runs the loop in the calling process. A run
  lasts as long as the `bun run ask` process.
- **Why:** one client and no long runs to survive; a durable workflow adds a
  service to operate before anything needs it.
- **Rejected:** _a workflow engine (Temporal), one workflow per answer:_
  retries and resumable runs, at the cost of a new service to run, as for
  ingestion.
- **Cost:** a killed process leaves its answer `created` for good. Replay
  ignores it, so the conversation continues; nothing resumes it.

### Our own model layer

- **Chose:** `src/server/llm/` defines neutral messages, parts, tools, stop
  reasons and errors, and one adapter per provider on its official SDK
  (Anthropic Messages API, OpenAI Responses API). `ANSWER_MODEL`
  (`<provider>:<model>`) picks the model. Only `providers/` imports an SDK.
- **Why:** the loop needs one call, "run a turn", and a few hundred lines
  cover it for two providers. Owning it keeps provider details (thinking
  blocks, encrypted reasoning, refusal fallbacks) visible and testable.
- **Rejected:** _LangChain:_ abstractions over prompts, chains and memory the
  loop doesn't use, and its own message format between us and the provider.
  _The Vercel AI SDK:_ closer to what we need, but its own loop and message
  types would decide how thinking and tool results are replayed, which is
  the part we must control exactly.
- **Cost:** each new provider is an adapter to write and check by hand.

### Anthropic by default

- **Chose:** `anthropic:claude-opus-5-5`, effort `high`, adaptive thinking,
  streaming, 64,000 output tokens, and the server-side refusal fallback.
  `openai:gpt-5.6-terra` works the same way through `ANSWER_MODEL`.
- **Why:** a strong default while evaluations decide; the model and its
  settings are what the evaluations will compare first.

### 32 tool steps, then a forced answer

- **Chose:** up to 32 steps may call tools. A 33rd step still sends the
  tools, so the prompt stays the same and cached, but with tool choice
  `"none"` and a note asking for the final answer.
- **Why:** deliberately high while evaluations measure how many steps
  questions need; a lower cap would cut runs short and hide that number.
  The prompt also says how much research each kind of question needs.
- **Revisit:** set it to about the 95th percentile of steps used, plus
  headroom.

### Four tools, scoped to the conversation

- **Chose:** `semantic_search`, `read_document`, `find_documents` and
  `list_folder`. A conversation's data sources are fixed when it starts;
  ids and filters from the model can narrow them, never widen them. Ids are
  `<data source>/<path>`, and `parseId` is the only place model input
  becomes a data source.
- **`under`:** narrows a search to a data source, a folder, or one document:
  a chunk's `parents` start with its document id, so the same filter works
  for both.
- **Errors:** an unknown tool, invalid input or a failure reaches the model
  as an errored result with a short reason; details go only to the log.

### 16 chunks per step

- **Chose:** a step's `semantic_search` calls share 16 chunks:
  `ceil(16 / calls)` each.
- **Why:** several searches in one step don't multiply what the model reads.
  Search output has no character cap: top-K bounds it.

### `read_document`: slices, and grep with offsets

- **Chose:** the latest revision's processed text, a slice at a time, within
  8,000 characters including the footer that gives the next offset. `grep`
  finds lines containing literal text, ignoring case, each with the offset
  where its line starts: `L50 (offset 1519): …`.
- **Why the offset:** passed back as `offset`, it reads from that line, so
  the model reaches a match in one call instead of paging to it. A grep that
  returns bare lines leaves the model guessing where to read.
- **Why literal:** a regular expression written by the model could hang the
  process.
- **`grep` with `offset` is an error:** grep always searches the whole
  document, and ignoring `offset` would let the model think it didn't.
- **Cost:** each call downloads the processed copy again; a cache waits
  until evaluations show long documents read page by page.

### Append-only history, replayed every step

- **Chose:** every request replays the conversation from the stored rows:
  each question, each step's parts in order, and each tool result as the
  model received it, with a fixed system prompt and tools in a fixed order.
  Provider parts (Anthropic thinking, OpenAI encrypted reasoning) go back
  only to the provider that produced them. Exchanges that failed, were
  cancelled or never finished are left out.
- **Why:** an unchanged prefix keeps the provider's prompt cache and lets
  the model keep its earlier thinking. Anything that renders differently on
  a later request (a date taken from "now", another tool order, reordered
  parts) silently loses both, so the question's date is the day it was
  asked, and parts are stored as `json`, which keeps them exactly as
  received.
- **Check:** `bun run conversation <uid>` before and after a follow-up: the
  first output must be an exact prefix of the second.
- **Cost:** nothing is pruned yet, so a long conversation ends with "This
  conversation is too long; start a new one."

### What the documents don't cover

- **Chose:** the prompt asks the model to name the documents it relied on,
  to say what they don't cover, and to label its own inferences.
- **Not yet:** citations tied to the exact revision and text the model saw,
  and checking an answer against them. They come after the first
  evaluation set, which measures how often answers make claims nobody can
  check.

### No lock on a conversation

- **Chose:** two questions asked at once in one conversation both run.
- **Why:** there is one client. Each sees the other only once it succeeds.

## The model layer's contracts

- **`LlmPart`**: text, a tool call, or an opaque provider part. Keep the
  produced order, never edit a provider part, and send it only to its
  provider.
- **`system_note`**: our instruction mid-conversation, only right after a
  question or tool results. Anthropic receives it as a system message,
  OpenAI as a developer message.
- **Stop reasons:** `end`, `tool_calls`, `max_tokens`, `refused`, `other`.
  `rawStop` is the provider's own value, for logs only.
- **`LlmError` kinds:** `context_too_long`, `rate_limited`, `unavailable`,
  `invalid_request`, `other`. An abort is the SDK's own error: the loop
  checks the signal, not the error type.

## Data model

`src/server/db/migrations/0002_conversations.sql`:

| Table           | One row per        | Holds                                                        |
| --------------- | ------------------ | ------------------------------------------------------------ |
| `conversations` | conversation       | a random `uid`, the data source ids, fixed at creation       |
| `messages`      | question or answer | the text; an answer's status and the error shown to the user |
| `message_steps` | model call         | provider, model, the parts as `json`, stop reason, token use |
| `tool_calls`    | tool call          | the provider's call id, input, status, the exact output      |

## How a run ends

| Outcome                | Shown to the user                                 |
| ---------------------- | ------------------------------------------------- |
| An answer              | the answer                                        |
| Ctrl-C                 | `cancelled` (exit 130)                            |
| Refusal                | The model declined to answer.                     |
| Output limit reached   | The answer was cut off.                           |
| Unknown stop reason    | The model stopped unexpectedly.                   |
| No text                | The model returned no answer.                     |
| Tools on the last step | The model kept calling tools after the last step. |
| Context too long       | This conversation is too long; start a new one.   |
| Other provider error   | The model request failed.                         |
| Anything else          | The answer failed.                                |

Every failure is saved as the answer's status and error, with the details
in the log only. The next question in the conversation answers normally.

## Not built yet

| Left out                       | What brings it in                          |
| ------------------------------ | ------------------------------------------ |
| Citations and evidence checks  | The first evaluation set                   |
| Context management and pruning | Conversations that reach the context limit |
| An HTTP API                    | A UI or another client                     |
| More providers                 | An evaluation that wants to compare them   |
