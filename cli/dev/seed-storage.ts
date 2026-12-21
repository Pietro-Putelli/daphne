// Uploads dev/sample-docs/ to the source-document bucket (`bun run storage:seed`).
//
// Each folder directly under dev/sample-docs/ is a data source, so the file
// dev/sample-docs/<data_source>/<path> is uploaded with the key
// sources/<data_source>/<path>. Every file is uploaded, including hidden and
// unsupported ones: the ingest worker must skip those, and they are here so it
// has something to skip.
//
// Running it again uploads only files whose content changed. Unchanged files
// keep their LastModified, so ingest does not see them as new. Files removed
// from dev/sample-docs/ are not deleted from the bucket.
import { readdir } from "node:fs/promises";
import path from "node:path";
import { headObject, putObject, sourcesPrefix } from "@/server/storage";

const sampleDocsDir = path.join(import.meta.dir, "../../dev/sample-docs");

// Bun reports Markdown as "text/markdown" with no charset, and the sample
// text files are all UTF-8.
const textContentTypes: Record<string, string> = {
  ".md": "text/markdown; charset=utf-8",
  ".markdown": "text/markdown; charset=utf-8",
  ".txt": "text/plain; charset=utf-8",
};

const entries = await readdir(sampleDocsDir, {
  recursive: true,
  withFileTypes: true,
});
const files = entries
  .filter((entry) => entry.isFile() && entry.name !== ".DS_Store")
  .map((entry) => path.join(entry.parentPath, entry.name))
  .sort();

let uploadedCount = 0;
for (const file of files) {
  const key =
    sourcesPrefix +
    path.relative(sampleDocsDir, file).split(path.sep).join("/");
  const body = await Bun.file(file).bytes();
  const md5 = new Bun.CryptoHasher("md5").update(body).digest("hex");

  // The seed's uploads are single-part to an SSE-S3 bucket, so the ETag of an
  // unchanged file equals its MD5. See StoredObject in src/server/storage.ts.
  const existing = await headObject(key);
  if (existing?.etag === md5) {
    console.log(`unchanged  ${key}`);
    continue;
  }

  const contentType =
    textContentTypes[path.extname(file).toLowerCase()] ?? Bun.file(file).type;
  await putObject({ key, body, contentType });
  uploadedCount++;
  console.log(`${existing ? "updated" : "uploaded"}   ${key}`);
}

console.log(
  `\n${uploadedCount} uploaded, ${files.length - uploadedCount} unchanged.`,
);
