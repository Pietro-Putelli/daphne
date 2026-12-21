import {
  deleteObject,
  listObjects,
  processedPrefix,
  putObject,
} from "@/server/storage";
import type { DataSource } from "./data-sources";
import type { Section } from "./sections";

// The processed copy of each document: the text its chunks were cut from,
// kept in the bucket next to the originals. A reader can then show a whole
// document, or the exact revision an answer cited, without downloading and
// parsing the original again: for a PDF that means Tika, and the original's
// key holds only its newest bytes.
//
// One copy per distinct text of a document, at
// `processed/<data source uid>/<document id>/<content hash>.json`:
// - the content hash is the revision row's `content_hash`, so every revision
//   names its copy without a column of its own, and revisions that changed
//   only metadata share one;
// - the data source's uid, random and never reused, keeps a data source
//   recreated under an old name from finding the old one's copies.
//
// A copy is written before the revision that names it (see writes.ts), so
// every revision recorded since copies exist has one; `rechunk` gives older
// documents theirs. A write that fails after it can leave a copy no
// revision names; nothing reads it, and the next write of that text reuses
// the key.

/** What a processed copy holds, stored as JSON. */
export type DocumentText = {
  /** `sectionText(sections)`: exactly the text the chunks were cut from. */
  fullText: string;
  /** The rendered tree the splitter read, title section included. */
  sections: Section;
};

/**
 * Writes the document's processed copy for this text. Writing it again
 * replaces it with the same text, so a retried upsert converges.
 */
export async function saveDocumentText({
  dataSource,
  documentId,
  contentHash,
  text,
}: {
  dataSource: DataSource;
  documentId: string;
  contentHash: string;
  text: DocumentText;
}): Promise<void> {
  await putObject({
    key: `${documentTextPrefix({ dataSource, documentId })}${contentHash}.json`,
    body: JSON.stringify(text),
    contentType: "application/json",
  });
}

/**
 * Deletes every processed copy of the document, of all its revisions: a
 * deleted document is removed everywhere (answers keep their own copy of what
 * they cited). Deleting again finds nothing and changes nothing.
 */
export async function deleteDocumentTexts({
  dataSource,
  documentId,
}: {
  dataSource: DataSource;
  documentId: string;
}): Promise<void> {
  const prefix = documentTextPrefix({ dataSource, documentId });

  // The prefix also lists the copies of documents in a folder named like
  // this document (`a.md` and `a.md/b.md` can both exist in S3): only a
  // content hash right after it is this document's.
  for await (const { key } of listObjects({ prefix })) {
    if (/^[0-9a-f]{64}\.json$/.test(key.slice(prefix.length))) {
      await deleteObject(key);
    }
  }
}

function documentTextPrefix({
  dataSource,
  documentId,
}: {
  dataSource: DataSource;
  documentId: string;
}): string {
  return `${processedPrefix}${dataSource.uid}/${documentId}/`;
}
