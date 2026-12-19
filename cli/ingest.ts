// Brings Postgres and Qdrant in line with the source bucket
// (`bun run ingest [--data-source <name>] [--watch]`).
//
// Prints one line per file that changed, was skipped or failed, then the
// counts. Exits with code 1 when any file failed. `--watch` runs again every
// 60 seconds until stopped, also after a run that failed as a whole. Run one
// ingest at a time: see src/server/ingest/run.ts.
import { parseArgs } from "node:util";
import { getDb } from "@/server/db";
import { ingestConcurrency, tikaUrl } from "@/server/env";
import {
  formatIngestCounts,
  formatIngestEvent,
  runIngest,
  type IngestReport,
} from "@/server/ingest";

const watchIntervalMs = 60_000;

const { values } = parseArgs({
  args: Bun.argv.slice(2),
  options: {
    "data-source": { type: "string" },
    watch: { type: "boolean", default: false },
  },
});

const concurrency = ingestConcurrency(process.env.INGEST_CONCURRENCY);

// Checked up front, so a missing setting fails the run, not every PDF.
tikaUrl(process.env.TIKA_URL);

try {
  if (values.watch) {
    // A run that fails as a whole (the bucket or Postgres unreachable) is
    // reported, and the next one tries again.
    for (;;) {
      try {
        console.log(formatIngestCounts(await ingestOnce()));
      } catch (error) {
        console.error(
          `Run failed: ${error instanceof Error ? error.message : String(error)}`,
        );
      }

      await Bun.sleep(watchIntervalMs);
    }
  }

  const report = await ingestOnce();
  console.log(formatIngestCounts(report));
  if (report.counts.failed > 0) process.exitCode = 1;
} finally {
  await getDb().close();
}

function ingestOnce(): Promise<IngestReport> {
  return runIngest({
    dataSourceName: values["data-source"],
    concurrency,
    onEvent: (event) => console.log(formatIngestEvent(event)),
  });
}
