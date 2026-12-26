import type { Section } from "@/server/documents";
import type { Nodes, RootContent } from "mdast";
import { fromMarkdown } from "mdast-util-from-markdown";
import { frontmatterFromMarkdown } from "mdast-util-frontmatter";
import { gfmFromMarkdown, gfmToMarkdown } from "mdast-util-gfm";
import { toMarkdown } from "mdast-util-to-markdown";
import { frontmatter } from "micromark-extension-frontmatter";
import { gfm } from "micromark-extension-gfm";
import type { ParseResult } from "./parse";

/**
 * Turns a Markdown file into a section tree, as `blockSections` nests it. The
 * title is the front matter `title`, else the first `#` heading, else the file
 * name.
 */
export function parseMarkdown({
  text,
  fileName,
}: {
  text: string;
  fileName: string;
}): ParseResult {
  const tree = fromMarkdown(text, {
    extensions: [gfm(), frontmatter(["yaml"])],
    mdastExtensions: [gfmFromMarkdown(), frontmatterFromMarkdown(["yaml"])],
  });

  const frontMatterNode = tree.children.find((node) => node.type === "yaml");
  const frontMatter = parseFrontMatter(frontMatterNode?.value ?? "");
  if (frontMatter.kind === "invalid") {
    return { kind: "invalid-front-matter", reason: frontMatter.reason };
  }

  const firstH1 = tree.children.find(isH1);
  const title =
    frontMatter.title ?? ((firstH1 && plainText(firstH1).trim()) || fileName);

  const sections = blockSections({ blocks: tree.children, title });
  if (sections.length === 0) return { kind: "empty" };

  return {
    kind: "parsed",
    document: {
      mimeType: "text/markdown",
      title,
      tags: frontMatter.tags,
      author: frontMatter.author,
      createdAt: null,
      sourceUpdatedAt: null,
      content: { prefix: null, content: null, sections },
    },
  };
}

/**
 * The sections of Markdown whose title is already known, such as a record's
 * body. A `---` at its start is a line across the page, not front matter.
 */
export function markdownSections({
  text,
  title,
}: {
  text: string;
  title: string;
}): Section[] {
  const tree = fromMarkdown(text, {
    extensions: [gfm()],
    mdastExtensions: [gfmFromMarkdown()],
  });
  return blockSections({ blocks: tree.children, title });
}

/**
 * Nests a document's top-level blocks: a `#` or `##` heading opens a section
 * whose prefix is that heading, nested by level; every other block, deeper
 * headings included, becomes a content section in the section open at that
 * point.
 *
 * The first `#` heading is left out when it equals the title, because the
 * title section already starts every chunk with it.
 */
function blockSections({
  blocks,
  title,
}: {
  blocks: RootContent[];
  title: string;
}): Section[] {
  const firstH1 = blocks.find(isH1);
  const isTitleHeading = (node: RootContent) =>
    node === firstH1 && plainText(node).trim() === title;

  const root: Section = { prefix: null, content: null, sections: [] };
  // The sections currently open, from the root down, with their heading level.
  let open = [{ depth: 0, section: root }];
  for (const node of blocks) {
    if (node.type === "yaml" || isTitleHeading(node)) continue;

    // Each block is written back as Markdown; "-" bullets keep the chunk text
    // closer to how most sources write lists (the default is "*").
    const markdown = toMarkdown(node, {
      bullet: "-",
      extensions: [gfmToMarkdown()],
    });

    if (node.type === "heading" && node.depth <= 2) {
      open = open.filter((entry) => entry.depth < node.depth);
      const section: Section = {
        prefix: markdown,
        content: null,
        sections: [],
      };
      open[open.length - 1].section.sections.push(section);
      open.push({ depth: node.depth, section });
    } else {
      open[open.length - 1].section.sections.push({
        prefix: null,
        content: markdown,
        sections: [],
      });
    }
  }

  return root.sections;
}

function isH1(node: RootContent): boolean {
  return node.type === "heading" && node.depth === 1;
}

type FrontMatter =
  | {
      kind: "valid";
      title: string | null;
      tags: string[];
      author: string | null;
    }
  | { kind: "invalid"; reason: string };

/** Reads `title`, `tags` and `author` from YAML front matter; ignores other keys. */
function parseFrontMatter(yaml: string): FrontMatter {
  let data: unknown;
  try {
    data = yaml.trim() === "" ? {} : Bun.YAML.parse(yaml);
  } catch {
    // The parser's message can quote the front matter, which is source text
    // and must not reach logs.
    return { kind: "invalid", reason: "YAML does not parse" };
  }

  if (typeof data !== "object" || data === null || Array.isArray(data)) {
    return { kind: "invalid", reason: "front matter is not a set of keys" };
  }

  const fields: Record<string, unknown> = { ...data };
  const { title, tags = [], author } = fields;
  if (title !== undefined && (typeof title !== "string" || !title.trim())) {
    return { kind: "invalid", reason: "title must be non-empty text" };
  }
  if (author !== undefined && typeof author !== "string") {
    return { kind: "invalid", reason: "author must be text" };
  }
  if (!Array.isArray(tags) || !tags.every((tag) => typeof tag === "string")) {
    return { kind: "invalid", reason: "tags must be a list of text" };
  }

  return {
    kind: "valid",
    title: title ?? null,
    tags,
    author: author ?? null,
  };
}

/** The text of a node with its Markdown syntax removed, e.g. a heading's text. */
function plainText(node: Nodes): string {
  if ("value" in node && node.type !== "yaml") return node.value;
  if ("children" in node) return node.children.map(plainText).join("");
  return "";
}
