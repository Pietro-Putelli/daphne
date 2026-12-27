// Searches the indexed chunks from the command line:
//
//   bun run search "<question>" --data-source <name> [--data-source …]
//                  [--under <folder>] [--tags <a,b>] [--top-k <n>]
//
// `--under runbooks` keeps chunks of documents below the folder `runbooks/`
// (any depth); `--tags` keeps chunks of documents with at least one tag of
// each kind given: `priority:p1,status:open` needs both. Prints each hit's
// score, document, title and text.
import { parseArgs } from "node:util";
import { getDb } from "@/server/db";
import { runSearch } from "@/server/retrieval";

const { values, positionals } = parseArgs({
  args: Bun.argv.slice(2),
  options: {
    "data-source": { type: "string", multiple: true },
    under: { type: "string" },
    tags: { type: "string" },
    "top-k": { type: "string" },
  },
  allowPositionals: true,
});

if (positionals.length !== 1 || !values["data-source"]?.length) {
  console.error(
    'Usage: bun run search "<question>" --data-source <name> [--data-source …] ' +
      "[--under <folder>] [--tags <a,b>] [--top-k <n>]",
  );
  process.exit(1);
}

try {
  const under = values.under?.replace(/\/*$/, "/");
  const outcome = await runSearch({
    query: positionals[0],
    dataSources: values["data-source"] ?? [],
    topK: values["top-k"] === undefined ? undefined : Number(values["top-k"]),
    filter: {
      parents: under ? { in: [under] } : undefined,
      tags: values.tags ? { in: values.tags.split(",") } : undefined,
    },
  });

  if (outcome.kind === "invalid") {
    console.error(outcome.reason);
    process.exitCode = 1;
  } else if (outcome.kind === "unknown-data-sources") {
    console.error(`Unknown data sources: ${outcome.names.join(", ")}`);
    process.exitCode = 1;
  } else {
    if (outcome.hits.length === 0) console.log("No results.");
    for (const hit of outcome.hits) {
      console.log(
        `\n${hit.score.toFixed(3)}  ${hit.dataSource}/${hit.documentId} ` +
          `#${hit.chunkIndex}  "${hit.title}"  (revision ${hit.revisionId})`,
      );
      console.log(hit.text.trim().replace(/^/gm, "  │ "));
    }
  }
} finally {
  await getDb().close();
}
