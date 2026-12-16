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
} from "@/server/core";
import {
  getObject,
  headObject,
  listObjects,
  type StoredObject,
} from "@/server/storage";
import {
  isPdfFileName,
  isSupportedFileName,
  parseDocument,
  type ParseResult,
} from "./parse";
import { ExtractionError, parsePdf } from "./pdf";

/** The largest PDF ingest downloads; its text must still fit the text cap. */
const maxPdfBytes = 50 * 1024 * 1024;

// One ingest run: brings Postgres and Qdrant in line with the source bucket.
// A run holds no state of its own: it compares the bucket with the latest
// revisions every time, so re-running it after a crash at any point finishes
// the work (every write it makes is idempotent, see core/writes.ts).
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
  /** The bucket key, `<data source>/<document id>`. */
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
 * idempotent. A timed-out file is not retried in the same run, and its key
 * stays in `inFlight` until the stalled call settles, so a later run in the
 * same process (`--watch`) skips it rather than writing the same document at
 * the same time.
 */
const fileTimeoutMs = 10 * 60_000;

/**
 * Keys with a write attempt still running in this process, including
 * attempts that timed out and were abandoned.
 */
const inFlight = new Set<string>();

class FileTimeoutError extends Error {
  override name = "FileTimeoutError";
}

/**
 * Scans the bucket (or one data source's folder) and creates, updates and
 * deletes documents to match it. `onEvent` hears about every key as it is
 * done; unchanged keys skipped by their ETag are only counted.
 *
 * Throws when `dataSourceName` is not a data source name, or when the bucket
 * can't be listed or Postgres can't be read. Such a failure comes before any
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
      if (
        !force &&
        revision &&
        revision.s3Etag === object.etag &&
        revision.sourceUpdatedAt.getTime() === object.lastModified.getTime()
      ) {
        record({ outcome: "unchanged", key: object.key }, { quiet: true });
      } else {
        uploads.push({ dataSource, object });
      }
    }
    for (const documentId of latest.keys()) {
      if (files.has(documentId)) continue;
      // Still in the bucket, but skipped above (now hidden, or a type
      // Daphne no longer reads): it is no longer a document.
      const stillListed = listedKeys.has(`${name}/${documentId}`);
      removals.push({ dataSource, documentId, stillListed });
    }
  }

  await forEachConcurrently(uploads, concurrency, async (upload) =>
    record(await ingestFile(upload)),
  );
  await forEachConcurrently(removals, concurrency, async (removal) =>
    record(await removeDocument(removal)),
  );

  return report;
}

/** A bucket object that maps to a document Daphne can read. */
type SourceFile = StoredObject & { documentId: string };

type Removal = {
  dataSource: DataSource;
  documentId: string;
  /** The key was listed but skipped, so the object exists. */
  stillListed: boolean;
};

/**
 * Lists the bucket, keeping the keys that can be documents, grouped by data
 * source and then by document id. Every other key is recorded as skipped,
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
  const prefix = dataSourceName === undefined ? "" : `${dataSourceName}/`;

  for await (const object of listObjects({ prefix })) {
    const { key } = object;
    if (key.endsWith("/")) continue;
    listedKeys.add(key);

    const slash = key.indexOf("/");
    const skip = (detail: string) =>
      record({ outcome: "skipped", key, detail });
    if (slash <= 0) {
      skip("not inside a data source folder");
      continue;
    }
    const name = key.slice(0, slash);
    const documentId = key.slice(slash + 1);
    if (key.split("/").some((segment) => segment.startsWith("."))) {
      skip("hidden file or folder");
    } else if (!isValidDocumentId(documentId)) {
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
  const key = `${dataSource.name}/${documentId}`;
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
  const isPdf = isPdfFileName(documentId);
  if (object.sizeBytes > (isPdf ? maxPdfBytes : maxDocumentTextBytes)) {
    return {
      outcome: "too-large",
      key,
      detail: `${object.sizeBytes} bytes`,
    };
  }

  try {
    return await withRetries(key, async () => {
      const fetched = await getObject(key);
      if (!fetched) {
        // Deleted since the listing: the next run deletes its document.
        return { outcome: "skipped", key, detail: "deleted during the run" };
      }

      const fileName = path.posix.basename(documentId);
      const parsed: ParseResult = isPdf
        ? await parsePdf({
            fileName,
            bytes: fetched.body,
            ocrEnabled: dataSource.ocrEnabled,
          })
        : parseDocument({ fileName, bytes: fetched.body });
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
          sourceUpdatedAt: fetched.object.lastModified,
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
  const key = `${dataSource.name}/${documentId}`;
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
 */
async function withRetries<T>(key: string, fn: () => Promise<T>): Promise<T> {
  if (inFlight.has(key)) {
    throw new Error("an earlier attempt at this file is still running");
  }
  for (let attempt = 1; ; attempt++) {
    const work = fn();
    inFlight.add(key);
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
