// Shows or changes a data source's settings:
//
//   bun run data-source <name> [--ocr on|off] [--max-chunk-size <tokens>]
//
// A change applies to files ingested from then on. To re-read files already
// ingested with the new settings, run `bun run rechunk --data-source <name>`.
import { parseArgs } from "node:util";
import { findDataSource, updateDataSourceSettings } from "@/server/documents";
import { getDb } from "@/server/db";

const usage =
  "Usage: bun run data-source <name> [--ocr on|off] [--max-chunk-size <64-2048>]";

const { values, positionals } = parseArgs({
  args: Bun.argv.slice(2),
  options: { ocr: { type: "string" }, "max-chunk-size": { type: "string" } },
  allowPositionals: true,
});

const [name] = positionals;
const maxChunkSizeText = values["max-chunk-size"];
const maxChunkSize =
  maxChunkSizeText === undefined
    ? undefined
    : /^\d+$/.test(maxChunkSizeText)
      ? Number(maxChunkSizeText)
      : NaN;

if (
  positionals.length !== 1 ||
  (values.ocr !== undefined && values.ocr !== "on" && values.ocr !== "off") ||
  (maxChunkSize !== undefined &&
    (!Number.isInteger(maxChunkSize) ||
      maxChunkSize < 64 ||
      maxChunkSize > 2048))
) {
  console.error(usage);
  process.exit(1);
}

try {
  const dataSource =
    values.ocr === undefined && maxChunkSize === undefined
      ? await findDataSource(name)
      : await updateDataSourceSettings({
          name,
          ocrEnabled:
            values.ocr === undefined ? undefined : values.ocr === "on",
          maxChunkSize,
        });

  if (!dataSource) {
    console.error(`No data source named ${name}.`);
    process.exitCode = 1;
  } else {
    console.log(
      `${dataSource.name}: model ${dataSource.embeddingModel}, ` +
        `OCR ${dataSource.ocrEnabled ? "on" : "off"}, ` +
        `chunks of at most ${dataSource.maxChunkSize} tokens`,
    );
  }
} finally {
  await getDb().close();
}
