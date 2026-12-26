import path from "node:path";
import {
  createDataSource,
  defaultEmbeddingModel,
  deleteDocument,
  EmbeddingError,
  isValidDocumentId,
  listDataSources,
  listLatestRevisions,
  maxDocumentTextBytes,
  upsertDocument,
  type DataSource,
  type DocumentRevision,
} from "@/server/documents";
import {
  getObject,
  headObject,
  listObjects,
  sourcesPrefix,
  type StoredObject,
} from "@/server/storage";
import {
  isPdfFileName,
  isSupportedFileName,
  parseFile,
  type ParseResult,
} from "./parse";
import { ExtractionError } from "./pdf";
import { isRecordFileName } from "./record";

/** The largest PDF ingest downloads; its text must still fit the text cap. */
const maxPdfBytes = 50 * 1024 * 1024;

// One ingest run: brings Postgres and Qdrant in line with the source bucket.
// A run holds no state of its own: it compares the bucket with the latest
// revisions every time, so re-running it after a crash at any point finishes
// the work (every write it makes is idempotent, see documents/writes.ts).
//
// Runs must not overlap: two runs writing the same document at once can fail
// on the one-latest-revision index. Nothing enforces this in v1.

export type IngestOutcome =
  | "created"
  | "updated"
  | "metadata-updated"
  | "unchanged"
  | "deleted"
  | "skipped"
  | "not-parsed"
  | "too-large"
  | "failed";

/** What happened to one bucket key, or one document no longer in it. */
export type IngestEvent = {
  outcome: IngestOutcome;
  /** The bucket key, `sources/<data source>/<document id>`. */
  key: string;
  /** Why, for skipped, not parsed, too large and failed keys. */
  detail?: string;
};

export type IngestReport = {
  counts: Record<IngestOutcome, number>;
  events: IngestEvent[];
};

/** One line for an event: `updated: ops/a.md (3 chunk(s), …)`. */
export function formatIngestEvent({
  outcome,
  key,
  detail,
}: IngestEvent): string {
  return `${outcome}: ${key}${detail ? ` (${detail})` : ""}`;
}

/** The report's counts on one line: `2 created, 0 updated, …`. */
export function formatIngestCounts({ counts }: IngestReport): string {
  return Object.entries(counts)
    .map(([outcome, count]) => `${count} ${outcome}`)
    .join(", ");
}

/** Attempts per file, the first included, before it is reported failed. */
const attemptsPerFile = 3;

/**
 * How long one attempt at one file may take. A stalled download or store
 * call then fails the file instead of holding a worker for good. The stalled
 * call itself can't be cancelled and may still finish later; its writes are
 * idempotent. A timed-out file is not retried in the same run, its worker
 * moves on to the next file, and the run waits for the stalled call before
 * it returns.
 */
const fileTimeoutMs = 10 * 60_000;

/**
 * Keys with a write attempt still running in this process, including
 * attempts that timed out and were abandoned, with that attempt. A run waits
 * for them before it returns (see `settleAbandonedAttempts`).
 */
const inFlight = new Map<string, Promise<unknown>>();

/**
 * Keys that were not parsed or too large, by the version (ETag and
 * LastModified) that was: later runs in this process (`--watch`) count them
 * again without downloading or parsing that version again. A PDF Tika timed
 * out on would otherwise go back to Tika every minute.
 */
const unreadable = new Map<
  string,
  { version: string; outcome: "not-parsed" | "too-large" }
>();

class FileTimeoutError extends Error {
  override name = "FileTimeoutError";
}

/**
 * Scans the bucket (or one data source's folder) and creates, updates and
 * deletes documents to match it. `onEvent` hears about every key as it is
 * done; unchanged keys skipped by their ETag are only counted.
 *
 * Throws when `dataSourceName` is neither a data source nor a bucket folder
 * with files to ingest, or when the bucket can't be listed or Postgres can't
 * be read. Such a failure comes before any
 * document is written, though new data sources may already have been
 * created. Failures of single files are reported, never thrown: one bad file
 * doesn't stop the run.
 */
export async function runIngest({
  dataSourceName,
  concurrency,
  force = false,
  onEvent = () => {},
}: {
  dataSourceName?: string;
  concurrency: number;
  /**
   * Download and upsert every file, even those whose ETag matches: `rechunk`.
   * Upsert still writes nothing for a document whose stored chunks match
   * what its text splits into now.
   */
  force?: boolean;
  onEvent?: (event: IngestEvent) => void;
}): Promise<IngestReport> {
  // An empty name would list the whole bucket, and one with "/" a folder
  // inside a data source, whose other documents would look deleted.
  if (dataSourceName !== undefined && !/^[^/]+$/.test(dataSourceName)) {
    throw new Error(
      `Invalid data source name ${JSON.stringify(dataSourceName)}.`,
    );
  }

  const report: IngestReport = {
    // Every outcome starts at 0; `satisfies` fails the build if one is
    // missing.
    counts: {
      created: 0,
      updated: 0,
      "metadata-updated": 0,
      unchanged: 0,
      deleted: 0,
      skipped: 0,
      "not-parsed": 0,
      "too-large": 0,
      failed: 0,
    } satisfies Record<IngestOutcome, number>,
    events: [],
  };
  const record = (event: IngestEvent, { quiet = false } = {}) => {
    report.counts[event.outcome]++;
    if (quiet) return;
    report.events.push(event);
    onEvent(event);
  };

  // The whole listing comes first: deletions are decided from it, so a
  // listing that fails halfway must not delete anything.
  const { listed, listedKeys } = await listSourceFiles({
    dataSourceName,
    record,
  });

  const existing = new Map(
    (await listDataSources()).map((dataSource) => [
      dataSource.name,
      dataSource,
    ]),
  );

  const names = new Set(listed.keys());
  if (dataSourceName === undefined) {
    for (const name of existing.keys()) names.add(name);
  } else if (existing.has(dataSourceName)) {
    names.add(dataSourceName);
  } else if (names.size === 0) {
    throw new Error(
      `No data source named ${dataSourceName}, and no files to ingest under ${sourcesPrefix}${dataSourceName}/.`,
    );
  }

  const uploads: { dataSource: DataSource; object: SourceFile }[] = [];
  const removals: Removal[] = [];
  for (const name of [...names].sort()) {
    const files = listed.get(name) ?? new Map<string, SourceFile>();
    const known = existing.get(name);
    // A folder with no supported file left and no data source yet has
    // nothing to create or delete.
    if (!known && files.size === 0) continue;

    const dataSource =
      known ??
      (await createDataSource({ name, embeddingModel: defaultEmbeddingModel }));

    const latest = new Map<string, DocumentRevision>(
      (await listLatestRevisions(dataSource.id)).map((revision) => [
        revision.documentId,
        revision,
      ]),
    );

    for (const object of files.values()) {
      const revision = latest.get(object.documentId);
      const failedBefore = unreadable.get(object.key);
      if (!force && revision && isUpToDate({ revision, object })) {
        record({ outcome: "unchanged", key: object.key }, { quiet: true });
      } else if (!force && failedBefore?.version === versionOf(object)) {
        record(
          { outcome: failedBefore.outcome, key: object.key },
          { quiet: true },
        );
      } else {
        uploads.push({ dataSource, object });
      }
    }

    for (const documentId of latest.keys()) {
      if (files.has(documentId)) continue;

      // Still in the bucket, but skipped above (now hidden, or a type
      // Daphne no longer reads): it is no longer a document.
      const stillListed = listedKeys.has(
        sourceKey({ dataSourceName: name, documentId }),
      );
      removals.push({ dataSource, documentId, stillListed });
    }
  }

  await forEachConcurrently(uploads, concurrency, async (upload) => {
    const event = await ingestFile(upload);
    if (event.outcome === "not-parsed" || event.outcome === "too-large") {
      unreadable.set(event.key, {
        version: versionOf(upload.object),
        outcome: event.outcome,
      });
    } else {
      unreadable.delete(event.key);
    }

    record(event);
  });

  await forEachConcurrently(removals, concurrency, async (removal) =>
    record(await removeDocument(removal)),
  );

  await settleAbandonedAttempts();
  return report;
}

/**
 * Whether the file hasn't changed since it was ingested, so this run can skip
 * downloading it.
 *
 * - Documents: same ETag and same upload time.
 * - Records: same ETag only. We store the date written inside the record, which
 *   never matches the upload time.
 */
function isUpToDate({
  revision,
  object,
}: {
  revision: DocumentRevision;
  object: SourceFile;
}): boolean {
  if (revision.s3Etag !== object.etag) {
    return false;
  }

  return (
    isRecordFileName(object.documentId) ||
    revision.sourceUpdatedAt.getTime() === object.lastModified.getTime()
  );
}

/** What identifies one version of a bucket object. */
function versionOf(object: StoredObject): string {
  return `${object.etag} ${object.lastModified.getTime()}`;
}

/**
 * Waits for the attempts that timed out and still run. A run returns only
 * after its writes have stopped, so a CLI can close the database and the
 * next `--watch` run doesn't add workers on top of them.
 */
export async function settleAbandonedAttempts(): Promise<void> {
  if (inFlight.size === 0) return;

  console.warn(
    `Waiting for ${inFlight.size} attempt(s) that timed out to finish.`,
  );
  await Promise.allSettled(inFlight.values());
}

/** A bucket object that maps to a document Daphne can read. */
type SourceFile = StoredObject & { documentId: string };

type Removal = {
  dataSource: DataSource;
  documentId: string;
  /** The key was listed but skipped, so the object exists. */
  stillListed: boolean;
};

/** The bucket key of a document's original file. */
function sourceKey({
  dataSourceName,
  documentId,
}: {
  dataSourceName: string;
  documentId: string;
}): string {
  return `${sourcesPrefix}${dataSourceName}/${documentId}`;
}

/**
 * Lists the source files (`sources/`), keeping the keys that can be
 * documents, grouped by data source and then by document id. Every other key is recorded as skipped,
 * except folder markers (keys ending in "/"), which are not files.
 * `listedKeys` holds every key listed, skipped or not.
 */
async function listSourceFiles({
  dataSourceName,
  record,
}: {
  dataSourceName: string | undefined;
  record: (event: IngestEvent) => void;
}): Promise<{
  listed: Map<string, Map<string, SourceFile>>;
  listedKeys: Set<string>;
}> {
  const listed = new Map<string, Map<string, SourceFile>>();
  const listedKeys = new Set<string>();
  const prefix =
    dataSourceName === undefined
      ? sourcesPrefix
      : `${sourcesPrefix}${dataSourceName}/`;

  for await (const object of listObjects({ prefix })) {
    const { key } = object;
    if (key.endsWith("/")) continue;
    listedKeys.add(key);

    const keyPath = key.slice(sourcesPrefix.length);
    const slash = keyPath.indexOf("/");
    const skip = (detail: string) =>
      record({ outcome: "skipped", key, detail });
    if (slash <= 0) {
      skip("not inside a data source folder");
      continue;
    }

    const name = keyPath.slice(0, slash);
    const documentId = keyPath.slice(slash + 1);
    if (keyPath.split("/").some((segment) => segment.startsWith("."))) {
      skip("hidden file or folder");
    } else if (!isValidDocumentId(keyPath)) {
      // The whole path: the data source's name is part of the id shown too.
      skip("invalid path");
    } else if (!isSupportedFileName(documentId)) {
      skip("unsupported file type");
    } else {
      const files = listed.get(name) ?? new Map<string, SourceFile>();
      files.set(documentId, { ...object, documentId });
      listed.set(name, files);
    }
  }

  return { listed, listedKeys };
}

/**
 * Ingests one document again from the bucket, whatever its ETag: what
 * `reconcile` does for a document whose chunks don't match its revision.
 */
export async function reingestDocument({
  dataSource,
  documentId,
}: {
  dataSource: DataSource;
  documentId: string;
}): Promise<IngestEvent> {
  const key = sourceKey({ dataSourceName: dataSource.name, documentId });
  let object: StoredObject | null;
  try {
    object = await withRetries(key, () => headObject(key));
  } catch (error) {
    return { outcome: "failed", key, detail: errorMessage(error) };
  }

  if (!object) {
    return {
      outcome: "skipped",
      key,
      detail: "not in the bucket; the next ingest deletes it",
    };
  }

  return ingestFile({ dataSource, object: { ...object, documentId } });
}

async function ingestFile({
  dataSource,
  object,
}: {
  dataSource: DataSource;
  object: SourceFile;
}): Promise<IngestEvent> {
  const { key, documentId } = object;

  // A cap on the file's size spares downloading what the cap on its text
  // would reject anyway. A PDF's text is much smaller than the file.
  const maxBytes = isPdfFileName(documentId)
    ? maxPdfBytes
    : maxDocumentTextBytes;
  if (object.sizeBytes > maxBytes) {
    return {
      outcome: "too-large",
      key,
      detail: `${object.sizeBytes} bytes`,
    };
  }

  try {
    return await withRetries(key, async () => {
      const fetched = await getObject(key, { maxBytes });
      if (!fetched) {
        // Deleted since the listing: the next run deletes its document.
        return { outcome: "skipped", key, detail: "deleted during the run" };
      }
      if (!fetched.body) {
        // Replaced by a larger file since the listing.
        return {
          outcome: "too-large",
          key,
          detail: `${fetched.object.sizeBytes} bytes`,
        };
      }

      const parsed: ParseResult = await parseFile({
        fileName: path.posix.basename(documentId),
        bytes: fetched.body,
        ocrEnabled: dataSource.ocrEnabled,
      });
      if (parsed.kind !== "parsed") {
        return {
          outcome: "not-parsed",
          key,
          detail: parseProblem(parsed),
        };
      }

      const result = await upsertDocument({
        dataSource,
        document: {
          documentId,
          ...parsed.document,
          // The downloaded bytes' own version, which may be newer than the
          // listing's.
          sourceUpdatedAt:
            parsed.document.sourceUpdatedAt ?? fetched.object.lastModified,
          s3Etag: fetched.object.etag,
        },
      });

      switch (result.kind) {
        case "created":
        case "updated":
          return {
            outcome: result.kind,
            key,
            detail:
              `${result.revision.chunkCount} chunk(s), ` +
              `${result.embeddedChunks} embedded, ${result.reusedChunks} reused`,
          };
        case "metadata-updated":
        case "unchanged":
          return { outcome: result.kind, key };
        case "too-large":
          return {
            outcome: "too-large",
            key,
            detail: `${result.textBytes} bytes of text`,
          };
        case "headings-too-long":
          return {
            outcome: "not-parsed",
            key,
            detail: `headings take ${result.headingTokens} tokens`,
          };
      }
    });
  } catch (error) {
    return { outcome: "failed", key, detail: errorMessage(error) };
  }
}

/**
 * Deletes a document that is no longer a readable file in the bucket. When
 * its key wasn't listed at all, the object is checked to be really gone
 * first: a listing can miss a key written while it ran.
 */
async function removeDocument({
  dataSource,
  documentId,
  stillListed,
}: Removal): Promise<IngestEvent> {
  const key = sourceKey({ dataSourceName: dataSource.name, documentId });
  try {
    return await withRetries(key, async () => {
      if (!stillListed && (await headObject(key))) {
        return { outcome: "skipped", key, detail: "created during the run" };
      }

      await deleteDocument({ dataSource, documentId });
      return { outcome: "deleted", key };
    });
  } catch (error) {
    return { outcome: "failed", key, detail: errorMessage(error) };
  }
}

/**
 * Calls `fn` up to 3 times, waiting 1 s, then 4 s, between attempts, each
 * attempt limited to 10 minutes. Refuses a key whose earlier attempt (from
 * any run in this process) is still running. An embedding failure or a Tika outage
 * (each already retried where it happened) and a timeout are not retried.
 * The run waits for a timed-out attempt before it returns.
 */
async function withRetries<T>(key: string, fn: () => Promise<T>): Promise<T> {
  if (inFlight.has(key)) {
    throw new Error("an earlier attempt at this file is still running");
  }

  for (let attempt = 1; ; attempt++) {
    const work = fn();
    inFlight.set(key, work);

    // Cleared when the attempt settles, even long after a timeout.
    work.then(
      () => inFlight.delete(key),
      () => inFlight.delete(key),
    );

    try {
      return await withTimeout(work);
    } catch (error) {
      const retryable = !(
        error instanceof EmbeddingError ||
        error instanceof ExtractionError ||
        error instanceof FileTimeoutError
      );
      if (!retryable || attempt === attemptsPerFile) throw error;

      await Bun.sleep(1000 * attempt ** 2);
    }
  }
}

async function withTimeout<T>(promise: Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(
      () => reject(new FileTimeoutError("timed out after 10 minutes")),
      fileTimeoutMs,
    );
  });

  try {
    return await Promise.race([promise, timeout]);
  } finally {
    clearTimeout(timer);
  }
}

/** Runs `fn` on every item, at most `concurrency` at a time. `fn` must not throw. */
async function forEachConcurrently<T>(
  items: T[],
  concurrency: number,
  fn: (item: T) => Promise<void>,
): Promise<void> {
  let next = 0;
  const worker = async () => {
    while (next < items.length) await fn(items[next++]);
  };

  await Promise.all(
    Array.from({ length: Math.min(concurrency, items.length) }, worker),
  );
}

function parseProblem(
  parsed: Exclude<ParseResult, { kind: "parsed" }>,
): string {
  switch (parsed.kind) {
    case "invalid-front-matter":
      return `invalid front matter: ${parsed.reason}`;
    case "invalid-record":
      return `invalid record: ${parsed.reason}`;
    case "extraction-failed":
      return `text extraction failed: ${parsed.reason}`;
    case "no-text":
      return "no text extracted (a scan? enable OCR for the data source)";
    default:
      return parsed.kind;
  }
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
