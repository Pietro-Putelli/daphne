/**
 * A document's structure, as the splitter consumes it.
 *
 * `prefix` is a heading: the splitter repeats it at the start of every chunk
 * taken from this section or any section inside it. `content` is a piece of
 * the document's text. Neither gets a separator added, so each must end with
 * its own "\n": `sectionText` joins them as they are.
 */
export type Section = {
  prefix: string | null;
  content: string | null;
  sections: Section[];
};

/** The document's full text: every prefix and content, in order. */
export function sectionText(section: Section): string {
  return (
    (section.prefix ?? "") +
    (section.content ?? "") +
    section.sections.map(sectionText).join("")
  );
}

/**
 * Puts a document's content under its title section, so every chunk starts
 * with `$title: …` (and `$author: …` and `$created: …` when known).
 *
 * The creation day can be there because it never changes. The source's update
 * time is deliberately left out: it would change the text of every chunk
 * whenever the date changes, forcing every chunk to be embedded again.
 */
export function renderDocumentTree({
  title,
  author,
  createdAt,
  content,
}: {
  title: string;
  author: string | null;
  createdAt: Date | null;
  content: Section;
}): Section {
  let prefix = `$title: ${singleLine(title)}\n`;
  if (author) prefix += `$author: ${singleLine(author)}\n`;
  if (createdAt) {
    // The day in UTC, so the text doesn't depend on the machine's time zone.
    prefix += `$created: ${createdAt.toISOString().slice(0, 10)}\n`;
  }

  return { prefix, content: null, sections: [content] };
}

function singleLine(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}
