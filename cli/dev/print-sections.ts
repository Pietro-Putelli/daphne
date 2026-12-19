// Prints the section tree of local files (`bun run sections <file or folder>...`).
// A folder prints every file below it, hidden ones included.
//
// Each line is one section: its prefix (a heading, repeated in every chunk
// below it) or its content, with long text shortened to one line.
import { readdir, stat } from "node:fs/promises";
import path from "node:path";
import {
  renderDocumentTree,
  sectionText,
  type Section,
} from "@/server/documents";
import { parseFile } from "@/server/ingest";

const maxShownChars = 90;

const inputs = Bun.argv.slice(2);
if (inputs.length === 0) {
  console.error("Usage: bun run sections <file or folder>...");
  process.exit(1);
}

for (const input of inputs) {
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
  const result = await parseFile({
    fileName: path.basename(file),
    bytes,
    ocrEnabled: false,
  });
  if (result.kind !== "parsed") {
    console.log(
      `not parsed: ${result.kind}` +
        (result.kind === "invalid-front-matter" ? ` (${result.reason})` : ""),
    );
    return;
  }

  const { document } = result;
  const tree = renderDocumentTree(document);
  console.log(
    `title: ${document.title} | tags: [${document.tags.join(", ")}] | ` +
      `author: ${document.author ?? "-"} | ${sectionText(tree).length} chars`,
  );
  printSection(tree, "");
}

function printSection(section: Section, indent: string) {
  if (section.prefix !== null) {
    console.log(`${indent}prefix   ${shorten(section.prefix)}`);
  }

  if (section.content !== null) {
    console.log(`${indent}content  ${shorten(section.content)}`);
  }

  // A section with neither (the root of a file's content) adds no level.
  const childIndent =
    section.prefix === null && section.content === null
      ? indent
      : `${indent}  `;
  for (const child of section.sections) printSection(child, childIndent);
}

function shorten(text: string): string {
  const shown = JSON.stringify(text);
  return shown.length <= maxShownChars
    ? shown
    : `${shown.slice(0, maxShownChars - 1)}…" (${text.length} chars)`;
}
