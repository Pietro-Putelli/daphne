import { createHash } from "node:crypto";
import type { DataSource } from "./data-sources";
import {
  documentParents,
  findLatestRevision,
  markDeleted,
  recordRevision,
  type DocumentRevision,
  type NewDocumentRevision,
} from "./revisions";
import { embedTexts } from "./embedder";
import { renderDocumentTree, sectionText, type Section } from "./sections";
import { splitDocument } from "./splitter";
import { deleteDocumentTexts, saveDocumentText } from "./texts";
import { tokenizerFor } from "./tokens";
import {
  deleteChunkPoints,
  readChunkPoints,
  updateChunkMetadata,
  writeChunkPoints,
  type ChunkPayload,
  type ChunkPoint,
} from "./vectors";

// Writing and deleting documents across the stores. Qdrant and the bucket's
// processed copy (texts.ts) are always written first and Postgres last, so
// Postgres never names a revision whose chunks or text are missing. Every
// step is safe to repeat: after a crash anywhere, calling again with the same
// input converges (see docs/storage.md, "Writing a document").

/**
 * The most text one document may hold, in UTF-8 bytes of its rendered text.
 * Embedding 5 MB is about 1.2 million tokens.
 */
export const maxDocumentTextBytes = 5 * 1024 * 1024;

/**
 * Titles and tags longer than this are cut to it: a tag is a filter value
 * and a title a label, and neither needs more. A cut never splits a UTF-16
 * surrogate pair.
 */
export const maxTitleOrTagLength = 512;

/** A parsed file, as ingest hands it to the documents module. */
export type DocumentInput = {
  /** The file's path inside the data source; see `isValidDocumentId`. */
  documentId: string;
  title: string;
  author: string | null;
  /** Null when the file doesn't say when it was created. */
  createdAt: Date | null;
  /** The parsed section tree, without the title section: upsertDocument adds it. */
  content: Section;
  mimeType: string;
  tags: string[];
  /** When the source last changed the document: a record's own date, else S3's LastModified. */
  sourceUpdatedAt: Date;
  s3Etag: string;
};

/**
 * Every outcome but a thrown error leaves the stores consistent. `too-large`
 * and `headings-too-long` are problems with the file: nothing was written,
 * and the previous revision, if any, stays latest.
 */
export type UpsertResult =
  | {
      kind: "created" | "updated";
      revision: DocumentRevision;
      /** Texts sent to the embedding API. */
      embeddedChunks: number;
      /** Chunks whose unchanged text kept its existing vector. */
      reusedChunks: number;
    }
  | { kind: "metadata-updated" | "unchanged"; revision: DocumentRevision }
  | { kind: "too-large"; textBytes: number }
  | { kind: "headings-too-long"; headingTokens: number };

/**
 * Makes `document` the latest revision of its document, doing only the work
 * its changes need:
 * - same text, metadata and file as the latest revision: nothing;
 * - same text, other tags, folders, update time or ETag: the chunks' payload
 *   is updated in place and a new revision recorded, without re-embedding;
 * - new text: chunks whose text didn't change keep their vectors, the rest
 *   are embedded, and the document's chunks are replaced.
 *
 * The first two shortcuts trust the latest revision only when Qdrant holds
 * exactly the chunks this text splits into. A write or delete that crashed
 * after touching Qdrant can leave other chunks, or none, behind a row whose
 * hashes still match; the full path then rewrites them (reusing whatever
 * vectors survived), so calling again always converges.
 *
 * Every call that gets past the checks on the file writes the text's
 * processed copy, the shortcuts included, so re-ingesting a document gives
 * it one if it has none. Qdrant and the copy are always written before
 * Postgres: a crash in between leaves the old row latest, and the next call
 * redoes the write.
 *
 * Throws on an invalid document id, an empty title or a data source whose
 * model Daphne doesn't know: those are bugs in the caller, not in the file.
 */
export async function upsertDocument({
  dataSource,
  document,
}: {
  dataSource: DataSource;
  document: DocumentInput;
}): Promise<UpsertResult> {
  document = {
    ...document,
    title: cutToLength(document.title),
    tags: storedTags(document.tags),
  };

  const { documentId } = document;
  if (document.title.trim() === "") {
    throw new Error(`Document ${documentId} has an empty title.`);
  }

  const parents = documentParents({
    dataSourceName: dataSource.name,
    documentId,
  });

  const tokenizer = tokenizerFor(dataSource.embeddingModel);
  if (!tokenizer) {
    throw new Error(`No tokenizer for ${dataSource.embeddingModel}.`);
  }

  const tree = renderDocumentTree(document);
  const text = sectionText(tree);
  const textBytes = Buffer.byteLength(text, "utf8");
  if (textBytes > maxDocumentTextBytes) return { kind: "too-large", textBytes };

  // The title is part of every chunk's text, so a new title is a content
  // change; it is in the metadata hash too, as the revision row stores it.
  const contentHash = sha256(text);
  const metadataHash = sha256(
    JSON.stringify([
      document.title,
      document.tags,
      parents,
      document.sourceUpdatedAt.toISOString(),
    ]),
  );

  const revisionFields: Omit<NewDocumentRevision, "chunkCount"> = {
    dataSourceId: dataSource.id,
    documentId,
    title: document.title,
    mimeType: document.mimeType,
    parents,
    tags: document.tags,
    sourceUpdatedAt: document.sourceUpdatedAt,
    contentHash,
    metadataHash,
    s3Etag: document.s3Etag,
    textSize: textBytes,
  };

  const split = splitDocument({
    tree,
    tokenizer,
    maxTokens: dataSource.maxChunkSize,
  });
  if (split.kind === "headings-too-long") return split;

  await saveDocumentText({
    dataSource,
    documentId,
    contentHash,
    text: { fullText: text, sections: tree },
  });

  const latest = await findLatestRevision({
    dataSourceId: dataSource.id,
    documentId,
  });

  // What Qdrant holds for the document now: the latest revision's chunks, or
  // whatever a crashed write or delete left.
  const stored: { payload: ChunkPayload; vector: number[] | null }[] = [];
  for await (const point of readChunkPoints({
    dataSource,
    filter: { documentId },
    withVectors: true,
  })) {
    stored.push(point);
  }

  const storedHashes = new Map(
    stored.map(({ payload }) => [payload.chunkIndex, payload.chunkHash]),
  );
  const chunksInSync =
    stored.length === split.chunks.length &&
    split.chunks.every(
      (chunk) => storedHashes.get(chunk.chunkIndex) === chunk.chunkHash,
    );
  if (latest?.contentHash === contentHash && chunksInSync) {
    const payloadInSync = stored.every(
      ({ payload }) =>
        sameStrings(payload.parents, parents) &&
        sameStrings(payload.tags, document.tags) &&
        payload.sourceUpdatedAt.getTime() ===
          document.sourceUpdatedAt.getTime(),
    );
    if (!payloadInSync) {
      await updateChunkMetadata({
        dataSource,
        filter: { documentId },
        metadata: {
          parents,
          tags: document.tags,
          sourceUpdatedAt: document.sourceUpdatedAt,
        },
      });
    }

    // Same metadata, file and chunk count as the row: if the payload differed,
    // a metadata update had crashed before its revision was recorded, and is
    // now undone. A different count means a re-split (a new chunk size)
    // crashed after its points were written: the row is recorded again. The
    // same goes for a file whose bytes changed but not what they say, such as
    // a record written with other spacing: with the old ETag in the row, every
    // ingest would download it again.
    if (
      latest.metadataHash === metadataHash &&
      latest.s3Etag === document.s3Etag &&
      latest.chunkCount === split.chunks.length
    ) {
      return { kind: "unchanged", revision: latest };
    }

    const revision = await recordRevision({
      ...revisionFields,
      chunkCount: split.chunks.length,
    });
    return { kind: "metadata-updated", revision };
  }

  // Embedding cache: the vectors of the stored chunks, by chunk hash.
  const vectorsByHash = new Map<string, number[]>();
  for (const { payload, vector } of stored) {
    if (vector) vectorsByHash.set(payload.chunkHash, vector);
  }

  const reusedChunks = split.chunks.filter((chunk) =>
    vectorsByHash.has(chunk.chunkHash),
  ).length;

  // A text repeated within the document is embedded once.
  const textsToEmbed = new Map<string, string>();
  for (const chunk of split.chunks) {
    if (!vectorsByHash.has(chunk.chunkHash)) {
      textsToEmbed.set(chunk.chunkHash, chunk.text);
    }
  }

  const embedded = await embedTexts({
    embeddingModel: dataSource.embeddingModel,
    texts: [...textsToEmbed.values()],
  });
  [...textsToEmbed.keys()].forEach((hash, index) =>
    vectorsByHash.set(hash, embedded[index]),
  );

  const points: ChunkPoint[] = split.chunks.map((chunk) => {
    const vector = vectorsByHash.get(chunk.chunkHash);
    if (!vector) throw new Error(`No vector for chunk ${chunk.chunkIndex}.`);

    return {
      vector,
      payload: {
        documentId,
        parents,
        tags: document.tags,
        sourceUpdatedAt: document.sourceUpdatedAt,
        chunkIndex: chunk.chunkIndex,
        chunkHash: chunk.chunkHash,
        text: chunk.text,
      },
    };
  });

  // Deleting first clears whatever the last write left, so a retry never
  // duplicates. Search finds no chunks for this document until the insert
  // finishes; after a crash in between, the next call finds Qdrant out of
  // step with the latest revision and writes the chunks again.
  await deleteChunkPoints({ dataSource, filter: { documentId } });
  await writeChunkPoints({ dataSource, points });
  const revision = await recordRevision({
    ...revisionFields,
    chunkCount: points.length,
  });

  return {
    kind: latest ? "updated" : "created",
    revision,
    embeddedChunks: textsToEmbed.size,
    reusedChunks,
  };
}

export type DeleteResult =
  { kind: "deleted"; revision: DocumentRevision } | { kind: "not-found" };

/**
 * Removes a document: deletes its chunks and its processed copies, then
 * marks its latest revision `deleted`. Both are deleted even when no latest
 * revision exists, which also clears what a crashed upsert left behind.
 * Repeating the call returns `not-found` and changes nothing.
 */
export async function deleteDocument({
  dataSource,
  documentId,
}: {
  dataSource: DataSource;
  documentId: string;
}): Promise<DeleteResult> {
  await deleteChunkPoints({ dataSource, filter: { documentId } });
  await deleteDocumentTexts({ dataSource, documentId });
  const revision = await markDeleted({
    dataSourceId: dataSource.id,
    documentId,
  });
  return revision ? { kind: "deleted", revision } : { kind: "not-found" };
}

/**
 * The tags as they are stored: each on one line, because the tools show it so
 * and a filter needs it exactly as shown, and none empty or repeated.
 */
function storedTags(tags: string[]): string[] {
  const cleaned = tags.map((tag) =>
    cutToLength(tag.replace(/\s+/g, " ").trim()).trimEnd(),
  );
  return [...new Set(cleaned)].filter((tag) => tag !== "");
}

function cutToLength(text: string): string {
  if (text.length <= maxTitleOrTagLength) return text;

  const cut = text.slice(0, maxTitleOrTagLength);
  // Drop a high surrogate whose low half was cut off.
  return /[\uD800-\uDBFF]$/.test(cut) ? cut.slice(0, -1) : cut;
}

function sameStrings(a: string[], b: string[]): boolean {
  return a.length === b.length && a.every((value, index) => value === b[index]);
}

function sha256(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}
