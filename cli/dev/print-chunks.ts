// Prints the chunks of local files (`bun run chunks <file or folder>...`).
// A folder prints every file below it, hidden ones included.
//
// `--max-chunk-size <tokens>` overrides the chunk size, to watch packing and
// cutting on small files: `bun run chunks dev/sample-docs --max-chunk-size 64`.
import { readdir, stat } from "node:fs/promises";
import path from "node:path";
import { parseArgs } from "node:util";
import {
  renderDocumentTree,
  splitDocument,
  tokenizerFor,
  type Tokenizer,
  defaultEmbeddingModel,
} from "@/server/documents";
import { parseFile } from "@/server/ingest";
import { KNOBS } from "@/server/knobs";

// The model data sources embed with; it decides the tokenizer.
const embeddingModel = defaultEmbeddingModel;

const { values, positionals } = parseArgs({
  args: Bun.argv.slice(2),
  options: { "max-chunk-size": { type: "string" } },
  allowPositionals: true,
});

const maxTokens = Number(values["max-chunk-size"] ?? KNOBS.defaultChunkTokens);
if (
  positionals.length === 0 ||
  !Number.isInteger(maxTokens) ||
  maxTokens < 16
) {
  console.error(
    "Usage: bun run chunks <file or folder>... [--max-chunk-size <tokens, at least 16>]",
  );
  process.exit(1);
}

const modelTokenizer = tokenizerFor(embeddingModel);
if (modelTokenizer === null) {
  throw new Error(`No tokenizer for ${embeddingModel}`);
}
const tokenizer: Tokenizer = modelTokenizer;

for (const input of positionals) {
  for (const file of await listFiles(input)) {
    await printFile(file, await Bun.file(file).bytes());
  }
}

async function listFiles(input: string): Promise<string[]> {
  if (!(await stat(input)).isDirectory()) return [input];

  const entries = await readdir(input, {
    recursive: true,
    withFileTypes: true,
  });
  return entries
    .filter((entry) => entry.isFile() && entry.name !== ".DS_Store")
    .map((entry) => path.join(entry.parentPath, entry.name))
    .sort();
}

async function printFile(file: string, bytes: Uint8Array) {
  console.log(`\n=== ${file}`);

  // PDFs go through Tika (TIKA_URL), without OCR.
  const parsed = await parseFile({
    fileName: path.basename(file),
    bytes,
    ocrEnabled: false,
  });
  if (parsed.kind !== "parsed") {
    console.log(
      `not parsed: ${parsed.kind}` +
        ("reason" in parsed ? ` (${parsed.reason})` : ""),
    );
    return;
  }

  const tree = renderDocumentTree(parsed.document);
  const split = splitDocument({ tree, tokenizer, maxTokens });
  if (split.kind === "headings-too-long") {
    console.log(`not split: headings take ${split.headingTokens} tokens`);
    return;
  }

  console.log(
    `${split.chunks.length} chunk(s), at most ${maxTokens} tokens each`,
  );
  for (const chunk of split.chunks) {
    console.log(
      `\n--- chunk ${chunk.chunkIndex} | ${chunk.tokenCount} tokens | ` +
        `sha256 ${chunk.chunkHash.slice(0, 12)}`,
    );
    console.log(chunk.text.trimEnd().replace(/^/gm, "│ "));
  }
}
