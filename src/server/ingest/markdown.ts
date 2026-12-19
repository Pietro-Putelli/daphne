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
 * Builds the section tree: a `#` or `##` heading opens a section whose
 * prefix is that heading, nested by level; every other
 * top-level block, deeper headings included, becomes a content section in the
 * section open at that point.
 *
 * The title is the front matter `title`, else the first `#` heading, else the
 * file name. A top-level `#` heading equal to the title is left out of the
 * tree, because the title section already starts every chunk with it.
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

  const firstH1 = tree.children.find(
    (node) => node.type === "heading" && node.depth === 1,
  );
  const title =
    frontMatter.title ?? ((firstH1 && plainText(firstH1).trim()) || fileName);
  const isTitleHeading = (node: RootContent) =>
    node === firstH1 && plainText(node).trim() === title;

  const content: Section = { prefix: null, content: null, sections: [] };
  // The sections currently open, from the root down, with their heading level.
  let open = [{ depth: 0, section: content }];
  for (const node of tree.children) {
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

  if (content.sections.length === 0) return { kind: "empty" };

  return {
    kind: "parsed",
    document: {
      mimeType: "text/markdown",
      title,
      tags: frontMatter.tags,
      author: frontMatter.author,
      content,
    },
  };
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
