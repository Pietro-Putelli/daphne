// Repair commands that compare Qdrant with Postgres and the bucket:
//
//   bun run reconcile [--data-source <name>]  delete orphaned chunks, rewrite
//                                             documents with a wrong chunk count
//   bun run rechunk [--data-source <name>]    re-read and re-split every file,
//                                             after a chunk size, OCR or
//                                             splitter change
//   bun run stats [--data-source <name>]      documents and chunks per data source
//
// Run them with no ingest running (see ingest/repair.ts). Exit code 1 when
// something couldn't be repaired.
import { parseArgs } from "node:util";
import { getDb } from "./db";
import { ingestConcurrency, tikaUrl } from "./env";
import {
  collectStats,
  reconcile,
  runIngest,
  type IngestEvent,
  type IngestReport,
} from "./ingest";

const { values, positionals } = parseArgs({
  args: Bun.argv.slice(2),
  options: { "data-source": { type: "string" } },
  allowPositionals: true,
});
const [command] = positionals;
const dataSourceName = values["data-source"];
const repaired = new Set([
  "created",
  "updated",
  "metadata-updated",
  "unchanged",
]);

try {
  switch (command) {
    case "reconcile":
      // Re-ingesting a PDF needs Tika: fail now, not on every PDF.
      tikaUrl(process.env.TIKA_URL);
      for (const report of await reconcile({ dataSourceName })) {
        const notRepaired = report.rewritten.filter(
          (event) => !repaired.has(event.outcome),
        ).length;
        console.log(
          `${report.dataSource}: ${report.orphansDeleted.length} orphaned ` +
            `document(s) deleted, ${report.rewritten.length - notRepaired} ` +
            `rewritten, ${notRepaired} not repaired`,
        );
        for (const documentId of report.orphansDeleted) {
          console.log(`  orphan deleted: ${documentId}`);
        }
        report.rewritten.forEach((event) => console.log(`  ${line(event)}`));
        if (notRepaired > 0) process.exitCode = 1;
      }
      break;
    case "rechunk": {
      tikaUrl(process.env.TIKA_URL);
      const report = await runIngest({
        dataSourceName,
        concurrency: ingestConcurrency(process.env.INGEST_CONCURRENCY),
        force: true,
        onEvent: (event) => console.log(line(event)),
      });
      console.log(summary(report));
      if (report.counts.failed > 0) process.exitCode = 1;
      break;
    }
    case "stats":
      for (const s of await collectStats({ dataSourceName })) {
        const flag =
          s.documentsOutOfStep === 0
            ? ""
            : `  ← ${s.documentsOutOfStep} document(s) out of step: run reconcile`;
        console.log(
          `${s.dataSource}: ${s.documents} document(s), ` +
            `${s.chunksInPostgres} chunk(s) in Postgres, ` +
            `${s.chunksInQdrant} in Qdrant${flag}`,
        );
      }
      break;
    default:
      console.error(
        "Usage: bun run reconcile|rechunk|stats [--data-source <name>]",
      );
      process.exitCode = 1;
  }
} finally {
  await getDb().close();
}

function line({ outcome, key, detail }: IngestEvent): string {
  return `${outcome}: ${key}${detail ? ` (${detail})` : ""}`;
}

function summary({ counts }: IngestReport): string {
  return Object.entries(counts)
    .map(([outcome, count]) => `${count} ${outcome}`)
    .join(", ");
}
