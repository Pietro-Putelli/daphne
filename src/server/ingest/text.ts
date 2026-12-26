import type { Section } from "@/server/documents";
import type { ParseResult } from "./parse";

/**
 * Plain text has no reliable headings, so each paragraph (text between blank
 * lines) becomes one content section, with no prefixes. This is not a
 * guess at structure: a wrong guess would put a false heading in every chunk.
 * Separate paragraphs let the splitter cut between them rather than
 * mid-sentence. The title is the file name.
 */
export function parsePlainText({
  text,
  fileName,
}: {
  text: string;
  fileName: string;
}): ParseResult {
  const sections = paragraphSections(text);
  if (sections.length === 0) return { kind: "empty" };

  return {
    kind: "parsed",
    document: {
      mimeType: "text/plain",
      title: fileName,
      tags: [],
      author: null,
      createdAt: null,
      sourceUpdatedAt: null,
      content: { prefix: null, content: null, sections },
    },
  };
}

/** One content section per paragraph; none when the text is only whitespace. */
export function paragraphSections(text: string): Section[] {
  return text
    .split(/\n[ \t]*\n/)
    .map((paragraph) => paragraph.replace(/^\n+/, "").trimEnd())
    .filter((paragraph) => paragraph.trim() !== "")
    .map((paragraph) => ({
      prefix: null,
      content: `${paragraph}\n`,
      sections: [],
    }));
}
