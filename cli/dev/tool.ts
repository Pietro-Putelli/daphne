// Runs one answer tool by hand, as the model would call it:
//
//   bun run tool <name> '<json input>' --data-source <name> [--data-source …]
//                [--top-k <n>]
//   bun run tool <name> '<json input>' --conversation <uid> [--top-k <n>]
//
// With --data-source, the data sources stand in for a conversation's scope;
// with --conversation, the call runs as the conversation's next one would.
// Prints exactly what the model would receive, then whether it was an error.
// Writes nothing.
import { parseArgs } from "node:util";
import {
  allocatedRefCount,
  findConversation,
  loadConversationScope,
  refAt,
  refsFor,
  runTool,
  type ConversationId,
} from "@/server/answers";
import { getDb } from "@/server/db";
import { findDataSources, type DataSource } from "@/server/documents";

const usage =
  "Usage: bun run tool <name> '<json input>' (--data-source <name> " +
  "[--data-source …] | --conversation <uid>) [--top-k <n>]";

const { values, positionals } = parseArgs({
  args: Bun.argv.slice(2),
  options: {
    "data-source": { type: "string", multiple: true },
    conversation: { type: "string" },
    "top-k": { type: "string", default: "16" },
  },
  allowPositionals: true,
});

const names = values["data-source"] ?? [];
const searchTopK = Number(values["top-k"]);
const hasOneScope = names.length > 0 !== (values.conversation !== undefined);
if (positionals.length !== 2 || !hasOneScope) {
  console.error(usage);
  process.exit(2);
}
if (!Number.isInteger(searchTopK) || searchTopK < 1) {
  console.error("--top-k must be a positive whole number.");
  process.exit(2);
}

let input: unknown;
try {
  input = JSON.parse(positionals[1]);
} catch {
  console.error('The input must be JSON, e.g. \'{"query":"…"}\'.');
  process.exit(2);
}

type Scope = {
  dataSources: DataSource[];
  conversationId: ConversationId | null;
  /** Refs already handed out: the call's own start after them. */
  allocatedRefs: number;
};

try {
  const scope = await openScope();
  if (scope) {
    const refs = Array.from(
      { length: refsFor(positionals[0], searchTopK) },
      (_, i) => refAt(scope.allocatedRefs + i),
    );
    const result = await runTool(positionals[0], input, {
      dataSources: scope.dataSources,
      conversationId: scope.conversationId,
      messageId: null,
      searchTopK,
      refs,
    });

    console.log(result.output);
    console.log(
      `\n[${result.ok ? "ok" : "error"}, ${result.output.length} characters]`,
    );
    if (!result.ok) process.exitCode = 1;
  }
} finally {
  await getDb().close();
}

/** What the call may read, or null after printing why there is nothing. */
async function openScope(): Promise<Scope | null> {
  if (values.conversation !== undefined) {
    const conversation = await findConversation(values.conversation);
    if (!conversation) {
      console.error(`No conversation ${values.conversation}.`);
      process.exitCode = 1;
      return null;
    }

    return {
      dataSources: await loadConversationScope(conversation),
      conversationId: conversation.id,
      allocatedRefs: await allocatedRefCount(conversation.id),
    };
  }

  const { dataSources, missing } = await findDataSources(names);
  if (missing.length > 0) {
    console.error(`Unknown data sources: ${missing.join(", ")}`);
    process.exitCode = 1;
    return null;
  }
  return { dataSources, conversationId: null, allocatedRefs: 0 };
}
