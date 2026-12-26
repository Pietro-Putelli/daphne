import type { DocumentInput } from "@/server/documents";

/**
 * A parsed Markdown document, as ingest hands it to `upsertDocument`: one
 * section per paragraph, without headings. Fields not given get fixed
 * defaults, so the same call always builds the same document.
 */
export function documentInput(
  documentId: string,
  {
    paragraphs,
    ...fields
  }: Partial<Omit<DocumentInput, "documentId" | "content">> & {
    paragraphs: string[];
  },
): DocumentInput {
  return {
    documentId,
    title: "Notes",
    author: null,
    createdAt: null,
    content: {
      prefix: null,
      content: null,
      sections: paragraphs.map((text) => ({
        prefix: null,
        content: `${text}\n`,
        sections: [],
      })),
    },
    mimeType: "text/markdown",
    tags: [],
    sourceUpdatedAt: new Date("2026-12-01T10:00:00Z"),
    s3Etag: '"etag-1"',
    ...fields,
  };
}
