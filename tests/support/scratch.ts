import { readdir } from "node:fs/promises";
import path from "node:path";
import {
  countChunksByDocument,
  createDataSource,
  defaultEmbeddingModel,
  deleteChunkPoints,
  findDataSource,
  listLatestRevisions,
  type DataSource,
} from "@/server/documents";
import { getDb } from "@/server/db";
import { deleteObject, listObjects, putObject } from "@/server/storage";

// Scratch data sources for tests, named so the cleanup can't touch anything
// else: `scratch-e2e-…` for the end-to-end test, each a top-level folder of
// the real source bucket and a row in Postgres, and `scratch-it-…` for the
// integration tests, a row in Postgres only.

export const sampleDocs = path.join(import.meta.dir, "../../dev/sample-docs");

export function scratchName(suffix: string): string {
  return `scratch-e2e-${crypto.randomUUID().slice(0, 8)}-${suffix}`;
}

/**
 * A new `scratch-it-…` name, for an integration test's data source. `suffix`
 * is lower-case letters only. Remove the data source with
 * `removeScratchDataSource`, in an `afterAll`.
 */
export function scratchItName(suffix: string): string {
  const name = `scratch-it-${crypto.randomUUID().slice(0, 8)}-${suffix}`;
  assertScratch(name);

  return name;
}

/**
 * Creates a `scratch-it-…` data source straight in Postgres, with no bucket
 * folder. Remove it with `removeScratchDataSource`, in an `afterAll`.
 */
export async function createScratchDataSource(
  suffix: string,
): Promise<DataSource> {
  return createDataSource({
    name: scratchItName(suffix),
    embeddingModel: defaultEmbeddingModel,
  });
}

function assertScratch(name: string) {
  if (!/^scratch-(e2e|it)-[0-9a-f]{8}-[a-z]+$/.test(name)) {
    throw new Error(`Refusing to touch non-scratch data source ${name}.`);
  }
}

/** Uploads every file below `dir` to `<name>/<prefix><path>`. */
export async function seed({
  name,
  dir,
  prefix = "",
}: {
  name: string;
  dir: string;
  prefix?: string;
}): Promise<string[]> {
  assertScratch(name);

  const entries = await readdir(dir, { recursive: true, withFileTypes: true });
  const keys: string[] = [];

  for (const entry of entries) {
    if (!entry.isFile() || entry.name === ".DS_Store") continue;

    const file = path.join(entry.parentPath, entry.name);
    const relative = path.relative(dir, file).split(path.sep).join("/");
    const key = `${name}/${prefix}${relative}`;

    await putObject({
      key,
      body: await Bun.file(file).bytes(),
      contentType: "application/octet-stream",
    });
    keys.push(key);
  }

  return keys;
}

/** Deletes the scratch data source's bucket objects, chunks and rows. */
export async function removeScratch(name: string): Promise<void> {
  assertScratch(name);

  for await (const object of listObjects({ prefix: `${name}/` })) {
    await deleteObject(object.key);
  }

  await removeScratchDataSource(name);
}

/**
 * Deletes the scratch data source's chunks and rows, documents' points
 * without a row included. Needs no bucket; does nothing when the data
 * source doesn't exist.
 */
export async function removeScratchDataSource(name: string): Promise<void> {
  assertScratch(name);

  const dataSource = await findDataSource(name);
  if (!dataSource) return;

  const documentIds = new Set([
    ...(await countChunksByDocument(dataSource)).keys(),
    ...(await listLatestRevisions(dataSource.id)).map((r) => r.documentId),
  ]);

  for (const documentId of documentIds) {
    await deleteChunkPoints({ dataSource, filter: { documentId } });
  }

  const sql = getDb();
  await sql`DELETE FROM documents WHERE data_source_id = ${dataSource.id}`;
  await sql`DELETE FROM data_sources WHERE id = ${dataSource.id}`;
}

/** Runs `bun run ingest` for one data source and SIGKILLs it after its first created document. */
export async function ingestAndKillAfterFirstDocument(
  name: string,
): Promise<string> {
  assertScratch(name);

  const proc = Bun.spawn(["bun", "cli/ingest.ts", "--data-source", name], {
    cwd: path.join(import.meta.dir, "../.."),
    stdout: "pipe",
    stderr: "ignore",
    env: { ...process.env, INGEST_CONCURRENCY: "1" },
  });

  const decoder = new TextDecoder();
  let output = "";
  const reader = proc.stdout.getReader();

  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;

    output += decoder.decode(value);
    if (/^created: /m.test(output)) {
      proc.kill("SIGKILL");
      break;
    }
  }

  await proc.exited;
  return output;
}
