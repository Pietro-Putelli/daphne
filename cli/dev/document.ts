// Writes one local file as a document, or deletes one, without uploading the
// file to the bucket (its processed copy still goes there):
//
//   bun run document upsert <data source> <file> [--document-id <path>]
//   bun run document delete <data source> <document id>
//
// The data source is created on first use. The document id defaults to the
// file's name; pass `--document-id runbooks/oncall/pager.md` to put it in
// folders. The file's modification time stands in for S3's LastModified, unless
// the file is a record, which has its own. Its MD5 stands in for the ETag, as
// S3 computes it for a single-part upload.
//
// Needs Postgres, Qdrant (`bun run qdrant:init`), the bucket (SOURCES_BUCKET)
// and OPENAI_API_KEY; a PDF also needs Tika (TIKA_URL).
import { stat } from "node:fs/promises";
import path from "node:path";
import { parseArgs } from "node:util";
import {
  createDataSource,
  deleteDocument,
  findDataSource,
  upsertDocument,
  type DataSource,
  defaultEmbeddingModel,
} from "@/server/documents";
import { getDb } from "@/server/db";
import { parseFile, parseProblem } from "@/server/ingest";

// The model new data sources embed with.
const embeddingModel = defaultEmbeddingModel;

const usage =
  "Usage: bun run document upsert <data source> <file> [--document-id <path>]\n" +
  "       bun run document delete <data source> <document id>";

const { values, positionals } = parseArgs({
  args: Bun.argv.slice(2),
  options: { "document-id": { type: "string" } },
  allowPositionals: true,
});

const [command, dataSourceName, target] = positionals;
if (
  positionals.length !== 3 ||
  (command !== "upsert" && command !== "delete") ||
  (command === "delete" && values["document-id"] !== undefined)
) {
  console.error(usage);
  process.exit(1);
}

try {
  const dataSource = await findOrCreateDataSource(dataSourceName);
  if (command === "upsert") {
    await upsertFile(dataSource, target, values["document-id"]);
  } else {
    const result = await deleteDocument({ dataSource, documentId: target });
    console.log(
      result.kind === "deleted"
        ? `deleted: revision ${result.revision.id} of ${target}`
        : `not-found: ${target} has no latest revision (its chunks were deleted anyway)`,
    );
  }
} finally {
  await getDb().close();
}

async function findOrCreateDataSource(name: string): Promise<DataSource> {
  const existing = await findDataSource(name);
  if (existing) return existing;

  console.log(`Creating data source ${name} (${embeddingModel}).`);
  return createDataSource({ name, embeddingModel });
}

async function upsertFile(
  dataSource: DataSource,
  file: string,
  documentIdOption: string | undefined,
) {
  const documentId = documentIdOption ?? path.basename(file);
  const bytes = await Bun.file(file).bytes();

  const parsed = await parseFile({
    fileName: path.posix.basename(documentId),
    bytes,
    ocrEnabled: dataSource.ocrEnabled,
  });
  if (parsed.kind !== "parsed") {
    console.log(`not parsed: ${parseProblem(parsed)}`);
    process.exitCode = 1;
    return;
  }

  const started = performance.now();
  const result = await upsertDocument({
    dataSource,
    document: {
      documentId,
      ...parsed.document,
      sourceUpdatedAt:
        parsed.document.sourceUpdatedAt ?? (await stat(file)).mtime,
      s3Etag: new Bun.CryptoHasher("md5").update(bytes).digest("hex"),
    },
  });
  const elapsed = `${Math.round(performance.now() - started)} ms`;

  switch (result.kind) {
    case "created":
    case "updated":
      console.log(
        `${result.kind}: revision ${result.revision.id} of ${documentId}, ` +
          `${result.revision.chunkCount} chunk(s): ${result.embeddedChunks} ` +
          `embedded, ${result.reusedChunks} reused (${elapsed})`,
      );
      console.log(`parents: ${JSON.stringify(result.revision.parents)}`);
      break;
    case "metadata-updated":
    case "unchanged":
      console.log(
        `${result.kind}: revision ${result.revision.id} of ${documentId} (${elapsed})`,
      );
      break;
    case "too-large":
      console.log(`too-large: ${result.textBytes} bytes of text`);
      break;
    case "headings-too-long":
      console.log(`headings-too-long: ${result.headingTokens} tokens`);
      break;
  }
}
