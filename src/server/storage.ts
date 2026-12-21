import {
  DeleteObjectCommand,
  GetObjectCommand,
  HeadObjectCommand,
  NoSuchKey,
  NotFound,
  PutObjectCommand,
  S3Client,
  paginateListObjectsV2,
} from "@aws-sdk/client-s3";
import { awsRegion, sourcesBucket } from "./env";

/**
 * Where each kind of object lives in the bucket (`SOURCES_BUCKET`). Only keys
 * under `sourcesPrefix` are source files, so ingest never takes a processed
 * copy, or any other object Daphne writes, for a data source folder.
 *
 * - `sources/<data source>/<path inside the data source>`: the original
 *   files, which ingest reads (src/server/ingest/run.ts).
 * - `processed/<data source uid>/<document id>/<content hash>.json`: the
 *   text ingest extracted from them (src/server/documents/texts.ts).
 */
export const sourcesPrefix = "sources/";
export const processedPrefix = "processed/";

/**
 * One object in the bucket.
 *
 * `key` is the full object path, prefix included (see `sourcesPrefix`).
 * `etag` changes whenever the bytes change. It equals the content's MD5 only
 * for single-part uploads to a bucket encrypted with SSE-S3, as
 * `putObject` does; multipart uploads and KMS encryption give other values.
 * Compare it with a computed MD5 only when every writer of the key is known to
 * meet those conditions, as the dev seed's are.
 */
export type StoredObject = {
  key: string;
  sizeBytes: number;
  lastModified: Date;
  etag: string;
};

let s3: S3Client | undefined;

function getS3() {
  return (s3 ??= new S3Client({ region: awsRegion(process.env.AWS_REGION) }));
}

function bucket() {
  return sourcesBucket(process.env.SOURCES_BUCKET);
}

/**
 * Yields every object whose key starts with `prefix` (the whole bucket by
 * default), following S3's pagination: one request per 1,000 keys.
 */
export async function* listObjects({
  prefix = "",
}: { prefix?: string } = {}): AsyncGenerator<StoredObject> {
  const pages = paginateListObjectsV2(
    { client: getS3() },
    { Bucket: bucket(), Prefix: prefix },
  );

  for await (const page of pages) {
    for (const object of page.Contents ?? []) {
      yield toStoredObject({
        key: object.Key,
        sizeBytes: object.Size,
        lastModified: object.LastModified,
        etag: object.ETag,
      });
    }
  }
}

/** Returns the object's metadata, or `null` if no object has this key. */
export async function headObject(key: string): Promise<StoredObject | null> {
  try {
    const head = await getS3().send(
      new HeadObjectCommand({ Bucket: bucket(), Key: key }),
    );
    return toStoredObject({
      key,
      sizeBytes: head.ContentLength,
      lastModified: head.LastModified,
      etag: head.ETag,
    });
  } catch (error) {
    if (error instanceof NotFound) return null;
    throw error;
  }
}

/**
 * Downloads the object's bytes, or returns `null` if no object has this key.
 * An object over `maxBytes` is not read: its `body` is `null`. Checking the
 * download itself matters because the object can be replaced by a larger one
 * after a listing gave its size.
 *
 * The returned metadata describes the bytes returned. Use it rather than an
 * earlier `headObject` result: the file can change between the two calls.
 */
export async function getObject(
  key: string,
  { maxBytes = Infinity }: { maxBytes?: number } = {},
): Promise<{ object: StoredObject; body: Uint8Array | null } | null> {
  try {
    const response = await getS3().send(
      new GetObjectCommand({ Bucket: bucket(), Key: key }),
    );
    if (!response.Body) {
      throw new Error(`S3 returned no body for "${key}".`);
    }

    const object = toStoredObject({
      key,
      sizeBytes: response.ContentLength,
      lastModified: response.LastModified,
      etag: response.ETag,
    });
    if (object.sizeBytes > maxBytes) {
      await response.Body.transformToWebStream().cancel();
      return { object, body: null };
    }

    const body = await response.Body.transformToByteArray();
    return { object, body };
  } catch (error) {
    if (error instanceof NoSuchKey) return null;
    throw error;
  }
}

/** Creates the object, or replaces it if the key already exists. */
export async function putObject({
  key,
  body,
  contentType,
}: {
  key: string;
  body: Uint8Array | string;
  contentType: string;
}): Promise<void> {
  await getS3().send(
    new PutObjectCommand({
      Bucket: bucket(),
      Key: key,
      Body: body,
      ContentType: contentType,
    }),
  );
}

/**
 * Deletes the object. Deleting a key that doesn't exist succeeds, so a
 * repeated call is a no-op.
 */
export async function deleteObject(key: string): Promise<void> {
  await getS3().send(new DeleteObjectCommand({ Bucket: bucket(), Key: key }));
}

// The SDK types every response field as optional. S3 always sends these, so a
// missing one means a broken response, not an expected case.
function toStoredObject(fields: {
  key: string | undefined;
  sizeBytes: number | undefined;
  lastModified: Date | undefined;
  etag: string | undefined;
}): StoredObject {
  const { key, sizeBytes, lastModified, etag } = fields;
  if (
    key === undefined ||
    sizeBytes === undefined ||
    lastModified === undefined ||
    etag === undefined
  ) {
    throw new Error(`S3 returned incomplete metadata for "${key ?? "?"}".`);
  }

  return { key, sizeBytes, lastModified, etag: etag.replaceAll('"', "") };
}
