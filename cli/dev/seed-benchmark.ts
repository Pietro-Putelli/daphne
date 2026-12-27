// Fills the bucket with a mock company's Slack threads, pull requests, Jira
// tickets and Confluence pages, from EnterpriseRAG-Bench:
//
//   bun run benchmark:seed [--per-app <n>] [--dry-run]
//
// It takes every item the benchmark's questions need from these four apps, and
// `--per-app` others from each (default 500), so that search has something to
// get wrong. A larger number only adds items. `--dry-run` uploads nothing and
// writes the records to dev/benchmark/records/, to read them.
//
// The items come from the benchmark's own JSON, not from the text files of its
// releases, which have no author, date or status. Only the files needed are
// downloaded, into dev/benchmark/repo/.
//
// Running it again uploads only records that changed, so a run that was
// stopped can be started again. Nothing is deleted from the bucket.
import { mkdir, rm } from "node:fs/promises";
import path from "node:path";
import { parseArgs } from "node:util";
import { isValidDocumentId } from "@/server/documents";
import { parseDocument } from "@/server/ingest";
import { listObjects, putObject, sourcesPrefix } from "@/server/storage";
import {
  appOf,
  benchmarkApps,
  toRecord,
  type BenchmarkApp,
} from "./benchmark-records";

const repositoryUrl = "https://github.com/onyx-dot-app/EnterpriseRAG-Bench.git";
// Fixed, so that everyone gets the same documents and the rules in
// benchmark-records.ts keep fitting them.
const commit = "d36685e273713975ee20299bbf1ab64165575b3c";

const benchmarkDir = path.join(import.meta.dir, "../../dev/benchmark");
const repositoryDir = path.join(benchmarkDir, "repo");
const recordsDir = path.join(benchmarkDir, "records");

const questionFiles = ["questions.jsonl", "extra_questions.jsonl"];
const indexFile = "generated_data/uuid_index.json";
const itemsDir = "generated_data/sources";

const uploadsAtOnce = 16;

type Item = { id: string; path: string; isNeeded: boolean };

/** A record ready to upload. */
type RecordFile = { app: BenchmarkApp; key: string; body: string };

type AppCounts = {
  records: number;
  uploaded: number;
  unchanged: number;
  incomplete: number;
  messages: number;
  messagesWithAuthor: number;
};

const { values } = parseArgs({
  args: Bun.argv.slice(2),
  options: {
    "per-app": { type: "string", default: "500" },
    "dry-run": { type: "boolean", default: false },
  },
});

const perApp = Number(values["per-app"]);
if (!Number.isInteger(perApp) || perApp < 0) {
  console.error("Usage: bun run benchmark:seed [--per-app <n>] [--dry-run]");
  process.exit(1);
}

const counts = new Map(benchmarkApps.map((app) => [app, emptyCounts()]));

await fetchRepository();
await downloadFiles([...questionFiles, indexFile]);
const items = await chooseItems();
await downloadFiles([
  ...questionFiles,
  indexFile,
  ...items.map((item) => `${itemsDir}/${item.path}`),
]);

const records = await convertItems(items);
if (records === null) process.exit(1);

if (values["dry-run"]) await writeRecords(records);
else await uploadRecords(records);
printCounts();

/** Gets the commit without its files, which `downloadFiles` adds. */
async function fetchRepository() {
  await mkdir(repositoryDir, { recursive: true });
  await git(["init", "--quiet"]);
  const head = await git(["rev-parse", "--verify", "--quiet", "HEAD"], {
    canFail: true,
  });
  if (head.trim() === commit) return;

  console.log("Fetching the benchmark's file list (about 20 seconds)…");
  await git(["config", "remote.origin.url", repositoryUrl]);
  await git([
    ...["fetch", "--quiet", "--depth", "1", "--filter=blob:none"],
    ...["origin", commit],
  ]);
  // No file is checked out until one is asked for.
  await setSparseFiles([]);
  await git(["checkout", "--quiet", "--detach", commit]);
}

/**
 * Puts these files on disk, downloading them together. Skipped when all are
 * there: with half a million paths to match, git takes seconds either way.
 */
async function downloadFiles(files: string[]) {
  const present = await Promise.all(
    files.map((file) => Bun.file(path.join(repositoryDir, file)).exists()),
  );
  if (present.includes(false)) await setSparseFiles(files);
}

/** Makes these the only files of the commit that are on disk. */
async function setSparseFiles(files: string[]) {
  // The patterns are those of .gitignore: a leading "/" means the root.
  const patterns = files.map(
    (file) => `/${file.replace(/[\\*?[\]]/g, "\\$&")}`,
  );
  await git(["sparse-checkout", "set", "--no-cone", "--stdin"], {
    input: patterns.join("\n") + "\n",
  });
}

async function git(
  args: string[],
  { input = "", canFail = false }: { input?: string; canFail?: boolean } = {},
): Promise<string> {
  const child = Bun.spawn(["git", ...args], {
    cwd: repositoryDir,
    stdin: new Blob([input]),
    stdout: "pipe",
    stderr: "pipe",
  });
  const [output, problem, exitCode] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  if (exitCode !== 0 && !canFail) {
    throw new Error(`git ${args[0]} failed: ${problem.trim()}`);
  }

  return output;
}

/**
 * The items the questions need, then the first `perApp` others of each app by
 * id. The ids are random, so those are a fair sample of the app.
 */
async function chooseItems(): Promise<Item[]> {
  const index = await readJsonObject(indexFile);
  const pathOf = (id: string) => {
    const itemPath = index[id];
    if (typeof itemPath !== "string") throw new Error(`No file for ${id}.`);
    return itemPath;
  };

  const { questionCount, ids: neededIds } = await neededDocuments();
  const others = new Map(benchmarkApps.map((app) => [app, 0]));
  const chosen: Item[] = [...neededIds].map((id) => ({
    id,
    path: pathOf(id),
    isNeeded: true,
  }));
  for (const id of Object.keys(index).sort()) {
    const itemPath = pathOf(id);
    const app = benchmarkApps.find((name) => itemPath.startsWith(`${name}/`));
    const count = app && others.get(app);
    if (count === undefined || count >= perApp || neededIds.has(id)) continue;

    others.set(appOf(itemPath), count + 1);
    chosen.push({ id, path: itemPath, isNeeded: false });
  }

  console.log(
    `${chosen.length} items: ${neededIds.size} that ${questionCount} questions need, and ${chosen.length - neededIds.size} others.`,
  );
  return chosen;
}

/** The documents of every question that these four apps can answer alone. */
async function neededDocuments(): Promise<{
  questionCount: number;
  ids: Set<string>;
}> {
  const apps: string[] = [...benchmarkApps];
  const ids = new Set<string>();
  let questionCount = 0;
  for (const file of questionFiles) {
    const text = await Bun.file(path.join(repositoryDir, file)).text();
    for (const line of text.split("\n").filter(Boolean)) {
      const question: unknown = JSON.parse(line);
      const documentIds = textList(question, "expected_doc_ids");
      const sources = textList(question, "source_types");
      if (documentIds.length === 0) continue;
      if (!sources.every((source) => apps.includes(source))) continue;

      questionCount++;
      for (const id of documentIds) ids.add(id);
    }
  }

  return { questionCount, ids };
}

/**
 * Turns the items into records, and reads each one as ingest will. Null when
 * any can't be converted: a value nobody mapped would otherwise be missing
 * from the index without a trace.
 */
async function convertItems(items: Item[]): Promise<RecordFile[] | null> {
  const files: RecordFile[] = [];
  const problems = new Map<string, number>();
  const addProblem = (problem: string) =>
    problems.set(problem, (problems.get(problem) ?? 0) + 1);

  for (const item of items) {
    const app = appOf(item.path);
    const appCounts = countsOf(app);
    const json = await readJsonObject(`${itemsDir}/${item.path}`);

    const converted = toRecord({ path: item.path, json });
    if (converted.kind === "unmapped") {
      addProblem(`${app}: no rule for ${converted.field}: ${converted.value}`);
      continue;
    }
    if (converted.kind === "incomplete") {
      appCounts.incomplete++;
      if (item.isNeeded) {
        console.warn(
          `A question needs ${item.path}, which has no ${converted.field}.`,
        );
      }
      continue;
    }

    const { key, record } = converted;
    const body = `${JSON.stringify(record, null, 2)}\n`;
    const parsed = parseDocument({
      fileName: path.posix.basename(key),
      bytes: new TextEncoder().encode(body),
    });
    if (parsed.kind !== "parsed") {
      const reason = "reason" in parsed ? ` (${parsed.reason})` : "";
      addProblem(`${app}: not parsed: ${parsed.kind}${reason}`);
      continue;
    }
    if (!isValidDocumentId(key)) {
      addProblem(`${app}: invalid path: ${key}`);
      continue;
    }

    appCounts.records++;
    appCounts.messages += record.messages.length;
    appCounts.messagesWithAuthor += record.messages.filter(
      (message) => message.author !== null,
    ).length;
    files.push({ app, key, body });
  }

  if (problems.size === 0) return files;

  console.error("Nothing uploaded. Add rules to benchmark-records.ts for:");
  for (const [problem, count] of problems) {
    console.error(`  ${problem} (${count} item(s))`);
  }
  return null;
}

async function writeRecords(records: RecordFile[]) {
  await rm(recordsDir, { recursive: true, force: true });
  for (const { key, body } of records) {
    await Bun.write(path.join(recordsDir, key), body);
  }
  console.log(`Dry run: the records are in ${recordsDir}.`);
}

async function uploadRecords(records: RecordFile[]) {
  const etags = new Map<string, string>();
  for (const app of benchmarkApps) {
    const prefix = `${sourcesPrefix}${app}/`;
    for await (const { key, etag } of listObjects({ prefix })) {
      etags.set(key, etag);
    }
  }

  // The uploads are single-part to an SSE-S3 bucket, so the ETag of an
  // unchanged record equals its MD5. See StoredObject in storage.ts.
  const changed = records.filter(({ app, key, body }) => {
    const md5 = new Bun.CryptoHasher("md5").update(body).digest("hex");
    const isUnchanged = etags.get(sourcesPrefix + key) === md5;
    if (isUnchanged) countsOf(app).unchanged++;
    return !isUnchanged;
  });

  for (let start = 0; start < changed.length; start += uploadsAtOnce) {
    const batch = changed.slice(start, start + uploadsAtOnce);
    await Promise.all(
      batch.map(async ({ app, key, body }) => {
        await putObject({
          key: sourcesPrefix + key,
          body,
          contentType: "application/json",
        });
        countsOf(app).uploaded++;
      }),
    );
  }
}

function printCounts() {
  console.table(
    Object.fromEntries(
      [...counts].map(([app, { messages, messagesWithAuthor, ...rest }]) => [
        app,
        {
          ...rest,
          "messages with author": `${messagesWithAuthor}/${messages}`,
        },
      ]),
    ),
  );
}

function emptyCounts(): AppCounts {
  return {
    records: 0,
    uploaded: 0,
    unchanged: 0,
    incomplete: 0,
    messages: 0,
    messagesWithAuthor: 0,
  };
}

function countsOf(app: BenchmarkApp): AppCounts {
  const appCounts = counts.get(app);
  if (!appCounts) throw new Error(`No counts for ${app}.`);

  return appCounts;
}

async function readJsonObject(file: string): Promise<Record<string, unknown>> {
  const value: unknown = await Bun.file(path.join(repositoryDir, file)).json();
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new Error(`${file} is not a JSON object.`);
  }

  return { ...value };
}

function textList(value: unknown, field: string): string[] {
  const list: unknown =
    typeof value === "object" && value !== null
      ? Reflect.get(value, field)
      : undefined;
  return Array.isArray(list)
    ? list.filter((item) => typeof item === "string")
    : [];
}
