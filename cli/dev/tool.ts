// Runs one answer tool by hand, as the model would call it:
//
//   bun run tool <name> '<json input>' --data-source <name> [--data-source …]
//                [--top-k <n>]
//
// The data sources stand in for a conversation's scope. Prints exactly what
// the model would receive, then whether it was an error. Writes nothing.
import { parseArgs } from "node:util";
import { refAt, refsFor, runTool } from "@/server/answers";
import { getDb } from "@/server/db";
import { findDataSources } from "@/server/documents";

const usage =
  "Usage: bun run tool <name> '<json input>' --data-source <name> " +
  "[--data-source …] [--top-k <n>]";

const { values, positionals } = parseArgs({
  args: Bun.argv.slice(2),
  options: {
    "data-source": { type: "string", multiple: true },
    "top-k": { type: "string", default: "16" },
  },
  allowPositionals: true,
});

const names = values["data-source"] ?? [];
const searchTopK = Number(values["top-k"]);
if (positionals.length !== 2 || names.length === 0) {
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

try {
  const { dataSources, missing } = await findDataSources(names);
  if (missing.length > 0) {
    console.error(`Unknown data sources: ${missing.join(", ")}`);
    process.exitCode = 1;
  } else {
    // No conversation, so nothing is saved: refs start from the first one.
    const refs = Array.from(
      { length: refsFor(positionals[0], searchTopK) },
      (_, i) => refAt(i),
    );
    const result = await runTool(positionals[0], input, {
      dataSources,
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
