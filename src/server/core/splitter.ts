import { createHash } from "node:crypto";
import type { Section } from "./sections";
import type { Tokenizer } from "./tokens";

/**
 * The most tokens a chunk may hold. Every chunk of every data source is cut
 * to this size, so it is a reviewed constant rather than a setting: two
 * machines with different values would mix chunk sizes in one data source.
 * Changing it means re-chunking every document.
 */
export const maxChunkTokens = 512;

export type Chunk = {
  /** The chunk's position in its document, from 0. */
  chunkOffset: number;
  text: string;
  /** SHA-256 of `text` in hex: unchanged text keeps its hash, and its vector. */
  chunkHash: string;
  tokenCount: number;
};

export type SplitResult =
  | { kind: "split"; chunks: Chunk[] }
  | { kind: "headings-too-long"; headingTokens: number };

/**
 * Cuts a document's section tree into chunks of at most `maxTokens` tokens.
 *
 * Every chunk starts with the headings above its text: the `$title` section,
 * then each `#` and `##` it sits under. A section that fits whole becomes one
 * chunk; small neighbouring sections share a chunk; a block too big for any
 * chunk is cut into equal pieces, at a sentence end when one is close.
 *
 * Token counts are sums of each heading's and block's own count. Tokens can
 * merge where two pieces meet, so encoding a whole chunk may differ from
 * `tokenCount` by a token or so; the embedding model's limit is far above it.
 *
 * Returns `headings-too-long` when the headings above some text take half of
 * `maxTokens` or more, leaving too little room for the text itself.
 */
export function splitDocument({
  tree,
  tokenizer,
  maxTokens = maxChunkTokens,
}: {
  tree: Section;
  tokenizer: Tokenizer;
  maxTokens?: number;
}): SplitResult {
  const counted = countSection({
    section: tree,
    inherited: [],
    limits: { tokenizer, maxTokens },
  });
  if (counted.kind === "headings-too-long") return counted;

  // Whitespace-only chunks come from blocks that are only whitespace, and
  // would embed as noise.
  const chunks = packChunks(counted.node, maxTokens)
    .filter((chunk) => chunk.text.trim() !== "")
    .map((chunk, chunkOffset) => ({
      chunkOffset,
      text: chunk.text,
      chunkHash: createHash("sha256").update(chunk.text).digest("hex"),
      tokenCount: chunk.tokenCount,
    }));

  return { kind: "split", chunks };
}

/** A piece of text and how many tokens it is. */
type CountedText = { text: string; tokenCount: number };

type Limits = { tokenizer: Tokenizer; maxTokens: number };

/**
 * A section once counted. `prefixes` are the headings above it, its own last;
 * children share the same heading objects, which is how a chunk writes each
 * heading once. Content is only ever on a leaf, and fits in a chunk together
 * with its headings. `tokenCount` is what the whole subtree costs as one
 * chunk, each heading counted once.
 */
type CountedSection = {
  prefixes: CountedText[];
  prefixTokens: number;
  content: CountedText | null;
  children: CountedSection[];
  tokenCount: number;
};

type CountResult =
  | { kind: "counted"; node: CountedSection }
  | { kind: "headings-too-long"; headingTokens: number };

function countSection({
  section,
  inherited,
  limits,
}: {
  section: Section;
  inherited: CountedText[];
  limits: Limits;
}): CountResult {
  const { tokenizer, maxTokens } = limits;
  let prefixes = inherited;
  let contentText = section.content;

  if (section.prefix !== null) {
    const heading = capHeading(section.prefix, limits);
    prefixes = [...inherited, heading.prefix];
    if (heading.overflow !== null) {
      contentText = heading.overflow + (contentText ?? "");
    }
  }

  // With each heading capped at an eighth of a chunk, the title, `#` and `##`
  // take at most three eighths. Only a deeper tree, such as a PDF outline,
  // can reach half.
  const prefixTokens = sumTokens(prefixes);
  if (prefixTokens >= maxTokens / 2) {
    return { kind: "headings-too-long", headingTokens: prefixTokens };
  }

  const children: CountedSection[] = [];
  let content: CountedText | null = null;

  if (contentText !== null) {
    const tokens = tokenizer.encode(contentText);
    const roomTokens = maxTokens - prefixTokens;
    const isLeaf =
      section.prefix === null &&
      section.sections.length === 0 &&
      tokens.length <= roomTokens;

    // Content beside a heading or subsections moves into a leaf of its own,
    // so the packer can put it in a different chunk from its siblings.
    if (isLeaf) {
      content = { text: contentText, tokenCount: tokens.length };
    } else {
      const pieces = splitContent({
        text: contentText,
        tokens,
        roomTokens,
        tokenizer,
      });

      for (const piece of pieces) {
        children.push({
          prefixes,
          prefixTokens,
          content: piece,
          children: [],
          tokenCount: prefixTokens + piece.tokenCount,
        });
      }
    }
  }

  for (const child of section.sections) {
    const counted = countSection({
      section: child,
      inherited: prefixes,
      limits,
    });

    if (counted.kind === "headings-too-long") {
      return counted;
    }

    children.push(counted.node);
  }

  // Children repeat this section's headings in their own counts; a chunk
  // made of the whole subtree writes them once.
  const tokenCount =
    prefixTokens +
    (content?.tokenCount ??
      sumTokens(children) - children.length * prefixTokens);

  return {
    kind: "counted",
    node: { prefixes, prefixTokens, content, children, tokenCount },
  };
}

/**
 * Limits a heading to an eighth of a chunk, so a long title or heading can't
 * crowd out the text below it. The cut heading ends in "..." and the rest
 * moves to the start of the section's content.
 */
function capHeading(
  prefix: string,
  { tokenizer, maxTokens }: Limits,
): { prefix: CountedText; overflow: string | null } {
  const maxHeadingTokens = Math.floor(maxTokens / 8);
  const tokens = tokenizer.encode(prefix);

  if (tokens.length <= maxHeadingTokens) {
    return {
      prefix: { text: prefix, tokenCount: tokens.length },
      overflow: null,
    };
  }

  const kept = cutBetweenCharacters({
    text: prefix,
    textStart: 0,
    tokens,
    start: 0,
    end: maxHeadingTokens,
    tokenizer,
  });
  const rest = prefix.slice(kept.text.length);

  // Over by only its line break: cutting would leave a heading ending in
  // "..." and move nothing but whitespace into the content.
  if (rest.trim() === "") {
    return {
      prefix: { text: prefix, tokenCount: tokens.length },
      overflow: null,
    };
  }

  const text = `${kept.text}...\n`;

  return {
    prefix: { text, tokenCount: tokenizer.encode(text).length },
    overflow: `...${rest}`,
  };
}

/**
 * Cuts text that is too long for one chunk into pieces of at most
 * `roomTokens` tokens.
 *
 * Pieces are equal in size rather than full ones followed by a short
 * remainder: 1,100 tokens with room for 450 become three pieces of about 367,
 * not 450, 450 and 200. Each cut then moves back to the nearest sentence end
 * or line break when there is one close by, so pieces read as whole thoughts.
 */
function splitContent({
  text,
  tokens,
  roomTokens,
  tokenizer,
}: {
  text: string;
  tokens: number[];
  roomTokens: number;
  tokenizer: Tokenizer;
}): CountedText[] {
  const pieces: CountedText[] = [];
  let start = 0;
  let textStart = 0;

  while (start < tokens.length) {
    // Recomputed for each piece: a cut moved back to a sentence end leaves
    // more for the rest, which may then need one more piece.
    const remaining = tokens.length - start;
    const pieceCount = Math.ceil(remaining / roomTokens);
    const target = start + Math.ceil(remaining / pieceCount);
    const end =
      target === tokens.length
        ? target
        : (findSentenceEnd({ tokens, start, target, tokenizer }) ?? target);

    const piece = cutBetweenCharacters({
      text,
      textStart,
      tokens,
      start,
      end,
      tokenizer,
    });

    pieces.push({ text: piece.text, tokenCount: piece.end - start });

    start = piece.end;
    textStart += piece.text.length;
  }

  return pieces;
}

/**
 * How far back from the even cut a sentence end may be: a piece shrinks by at
 * most a quarter. Further back, pieces get small and numerous; when no
 * sentence end is that close (a table, a long URL), the cut stays put.
 */
const sentenceSearchShare = 0.25;

/**
 * The latest cut in the last quarter of the piece that falls after a sentence
 * or a line, or null if there is none.
 */
function findSentenceEnd({
  tokens,
  start,
  target,
  tokenizer,
}: {
  tokens: number[];
  start: number;
  target: number;
  tokenizer: Tokenizer;
}): number | null {
  const earliest = target - Math.floor((target - start) * sentenceSearchShare);

  for (let cut = target; cut > start && cut >= earliest; cut--) {
    // Several tokens before the cut, enough to see a closing quote after the
    // full stop, or the start of the line a list number sits on.
    const before = tokenizer.decode(
      tokens.slice(Math.max(start, cut - 8), cut),
    );
    const after = tokenizer.decode([tokens[cut]]);
    if (isSentenceEnd(before, after)) return cut;
  }

  return null;
}

function isSentenceEnd(before: string, after: string): boolean {
  // After the line break, not before it, so the next piece starts a line.
  if (/\n[ \t]*$/.test(before)) return true;

  // "2." at the start of a line numbers a list item; it ends no sentence.
  if (/(^|\n)[ \t]*\d+\.$/.test(before)) return false;

  return /[.!?]["')\]]*$/.test(before) && /^\s/.test(after);
}

/**
 * Takes `tokens[start..end]` as text, moving the cut back when it would split
 * a character: one character can span several tokens (an emoji, an accented
 * letter), and a token boundary inside it decodes to U+FFFD.
 *
 * A cut is between characters exactly when the decoded tokens are the same as
 * the original text at that position.
 */
function cutBetweenCharacters({
  text,
  textStart,
  tokens,
  start,
  end,
  tokenizer,
}: {
  text: string;
  textStart: number;
  tokens: number[];
  start: number;
  end: number;
  tokenizer: Tokenizer;
}): { text: string; end: number } {
  // A UTF-8 character is at most 4 bytes and every token at least 1, so a
  // character boundary is at most 3 tokens back.
  for (let cut = end; cut > start && end - cut <= 3; cut--) {
    const piece = tokenizer.decode(tokens.slice(start, cut));
    if (text.startsWith(piece, textStart)) return { text: piece, end: cut };
  }

  throw new Error("No character boundary within 3 tokens of the cut");
}

/**
 * Packs a counted tree into chunks. A section that fits becomes one chunk.
 * Otherwise its children are gathered left to right while they fit, and a
 * child too big for any chunk is packed on its own, one level down.
 */
function packChunks(node: CountedSection, maxTokens: number): CountedText[] {
  if (node.tokenCount <= maxTokens) return [writeChunk(node)];

  const chunks: CountedText[] = [];
  let selection: CountedSection[] = [];
  let selectionTokens = node.prefixTokens;

  const flushSelection = () => {
    if (selection.length === 0) return;

    chunks.push(
      writeChunk({ ...node, children: selection, tokenCount: selectionTokens }),
    );
    selection = [];
    selectionTokens = node.prefixTokens;
  };

  for (const child of node.children) {
    if (child.tokenCount > maxTokens) {
      flushSelection();
      chunks.push(...packChunks(child, maxTokens));
      continue;
    }

    // The node's headings are already in the selection's count.
    const addedTokens = child.tokenCount - node.prefixTokens;
    if (selectionTokens + addedTokens > maxTokens) flushSelection();

    selection.push(child);
    selectionTokens += addedTokens;
  }

  flushSelection();

  return chunks;
}

/** Writes a subtree as one chunk: each heading once, before its first text. */
function writeChunk(node: CountedSection): CountedText {
  const written = new Set<CountedText>();
  let text = "";

  const write = (section: CountedSection) => {
    for (const prefix of section.prefixes) {
      if (written.has(prefix)) continue;

      written.add(prefix);
      text += prefix.text;
    }
    if (section.content !== null) text += section.content.text;
    section.children.forEach(write);
  };
  write(node);

  return { text, tokenCount: node.tokenCount };
}

function sumTokens(items: { tokenCount: number }[]): number {
  return items.reduce((total, item) => total + item.tokenCount, 0);
}
