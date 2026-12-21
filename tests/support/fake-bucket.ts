import { mock } from "bun:test";
import type { StoredObject } from "@/server/storage";

// An in-memory bucket for the tests that ingest or write documents (upserts
// write processed copies), so they need no AWS credentials, and the ingest
// tests can change a file between the listing and its download.

type FakeObject = {
  body: Uint8Array;
  etag: string;
  lastModified: Date;
  sizeBytes: number;
};

export type FakeBucket = ReturnType<typeof installFakeBucket>;

/**
 * Replaces `@/server/storage` with an in-memory bucket and returns its
 * controls. `mock.module` replaces the module for the whole `bun test`
 * process, already-imported copies included, so no test sharing the process
 * may need the real bucket.
 *
 * As with S3, an object's ETag is its body's MD5 (a single-part upload), and
 * as with the real module, `getObject` returns `body: null` for an object
 * over `maxBytes`.
 */
export function installFakeBucket() {
  const objects = new Map<string, FakeObject>();
  const hiddenFromListing = new Set<string>();
  const beforeDownload = new Map<string, () => void>();
  const failingDownloads = new Set<string>();
  let downloads: string[] = [];

  const storedObject = (key: string, object: FakeObject): StoredObject => ({
    key,
    sizeBytes: object.sizeBytes,
    lastModified: object.lastModified,
    etag: object.etag,
  });

  async function* listObjects({
    prefix = "",
  }: { prefix?: string } = {}): AsyncGenerator<StoredObject> {
    const keys = [...objects.keys()].filter(
      (key) => key.startsWith(prefix) && !hiddenFromListing.has(key),
    );

    // S3 lists keys in byte order.
    for (const key of keys.sort()) {
      const object = objects.get(key);
      if (object) yield storedObject(key, object);
    }
  }

  async function headObject(key: string): Promise<StoredObject | null> {
    const object = objects.get(key);
    return object ? storedObject(key, object) : null;
  }

  async function getObject(
    key: string,
    { maxBytes = Infinity }: { maxBytes?: number } = {},
  ): Promise<{ object: StoredObject; body: Uint8Array | null } | null> {
    downloads.push(key);

    const change = beforeDownload.get(key);
    beforeDownload.delete(key);
    change?.();

    if (failingDownloads.delete(key)) {
      throw new Error("connection reset by the fake bucket");
    }

    const object = objects.get(key);
    if (!object) return null;

    const body = object.sizeBytes > maxBytes ? null : object.body;
    return { object: storedObject(key, object), body };
  }

  async function putObject({
    key,
    body,
  }: {
    key: string;
    body: Uint8Array | string;
  }): Promise<void> {
    put({ key, body });
  }

  async function deleteObject(key: string): Promise<void> {
    objects.delete(key);
  }

  /**
   * Creates or replaces an object. `lastModified` defaults to now.
   * `sizeBytes` overrides the size the bucket reports, so a test can list a
   * file over a cap without holding its bytes; the body stays as given.
   */
  function put({
    key,
    body,
    lastModified = new Date(),
    sizeBytes,
  }: {
    key: string;
    body: Uint8Array | string;
    lastModified?: Date;
    sizeBytes?: number;
  }): void {
    const bytes =
      typeof body === "string" ? new TextEncoder().encode(body) : body;
    const etag = new Bun.CryptoHasher("md5").update(bytes).digest("hex");

    objects.set(key, {
      body: bytes,
      etag,
      lastModified,
      sizeBytes: sizeBytes ?? bytes.length,
    });
  }

  mock.module("@/server/storage", () => ({
    sourcesPrefix: "sources/",
    processedPrefix: "processed/",
    listObjects,
    headObject,
    getObject,
    putObject,
    deleteObject,
  }));

  return {
    put,
    remove(key: string): void {
      objects.delete(key);
    },
    /** Every key that starts with `prefix`, hidden ones included, sorted. */
    keys(prefix: string): string[] {
      return [...objects.keys()].filter((key) => key.startsWith(prefix)).sort();
    },
    /** The object's body as UTF-8 text, or `null` if no object has this key. */
    text(key: string): string | null {
      const object = objects.get(key);
      return object ? new TextDecoder().decode(object.body) : null;
    },
    /** Leaves the key out of listings; HEAD and downloads still find it. */
    hideFromListing(key: string): void {
      hiddenFromListing.add(key);
    },
    /** Runs `change` once, when the key's next download starts. */
    beforeDownload(key: string, change: () => void): void {
      beforeDownload.set(key, change);
    },
    /** Makes the key's next download throw, as a dropped connection would. */
    failNextDownload(key: string): void {
      failingDownloads.add(key);
    },
    /** The keys of every download requested since the last call, in order. */
    takeDownloads(): string[] {
      const taken = downloads;
      downloads = [];

      return taken;
    },
  };
}
