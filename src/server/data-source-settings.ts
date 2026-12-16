// Shows or changes a data source's settings
// (`bun run data-source <name> [--ocr on|off]`).
//
// A change applies to files ingested from then on. To re-read files already
// ingested with the new setting, run `bun run rechunk --data-source <name>`.
import { parseArgs } from "node:util";
import { findDataSource, setDataSourceOcr } from "./core";
import { getDb } from "./db";

const usage = "Usage: bun run data-source <name> [--ocr on|off]";

const { values, positionals } = parseArgs({
  args: Bun.argv.slice(2),
  options: { ocr: { type: "string" } },
  allowPositionals: true,
});
const [name] = positionals;
if (
  positionals.length !== 1 ||
  (values.ocr !== undefined && values.ocr !== "on" && values.ocr !== "off")
) {
  console.error(usage);
  process.exit(1);
}

try {
  const dataSource =
    values.ocr === undefined
      ? await findDataSource(name)
      : await setDataSourceOcr({ name, ocrEnabled: values.ocr === "on" });
  if (!dataSource) {
    console.error(`No data source named ${name}.`);
    process.exitCode = 1;
  } else {
    console.log(
      `${dataSource.name}: model ${dataSource.embeddingModel}, ` +
        `OCR ${dataSource.ocrEnabled ? "on" : "off"}`,
    );
  }
} finally {
  await getDb().close();
}
