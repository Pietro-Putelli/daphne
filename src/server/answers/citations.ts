// Citation refs: the 3-character codes that tag document text in tool
// results, and that answers cite as :cite[k3x] or :cite[k3x,p9a].

const alphabet = "abcdefghijklmnopqrstuvwxyz0123456789";

/** Every ref there is: 36³. A conversation can't hand out more. */
export const refCount = alphabet.length ** 3;

/** A tool's error when the conversation has no refs left to give it. */
export const refsExhausted =
  "This conversation has used all its citation references; start a new one.";

// The shuffle's seed. Changing it, or the alphabet, changes every ref handed
// out from then on; stored refs stay valid, because nothing recomputes them.
const shuffleSeed = 0x0da9e;

let refs: string[] | null = null;

/**
 * The ref at `index` of a fixed shuffle of all refs, so refs look random
 * rather than sequential but are the same in every process. Throws past
 * `refCount`.
 */
export function refAt(index: number): string {
  if (!Number.isInteger(index) || index < 0 || index >= refCount) {
    throw new Error(`No ref at index ${index}.`);
  }

  refs ??= shuffledRefs();
  return refs[index];
}

/**
 * Refs a tool call gets before it runs: one per document block it may
 * return. A search returns at most `searchTopK` blocks (each holds at least
 * one chunk); a read returns one. Titles and listings get none: a title is
 * not evidence. `open_ref` gets none: its block keeps the ref it has.
 */
export function refsFor(tool: string, searchTopK: number): number {
  if (tool === "semantic_search") return searchTopK;
  if (tool === "read_document") return 1;
  return 0;
}

/**
 * The refs cited in `answer`'s :cite[…] directives, trimmed, in order of
 * first appearance, without duplicates. Malformed items (`K3X`, `abcd`) are
 * kept: resolving them finds no source, and that gap is worth recording.
 * The forbidden form `:cite[k3x][p9a]` still counts both brackets, since the
 * model meant to cite both.
 */
export function parseCitedRefs(answer: string): string[] {
  const cited = new Set<string>();
  for (const directive of answer.matchAll(citeDirective)) {
    for (const bracket of directive[0].matchAll(/\[([^\]\n]*)\]/g)) {
      for (const item of bracket[1].split(",")) {
        const ref = item.trim();
        if (ref !== "") cited.add(ref);
      }
    }
  }
  return [...cited];
}

/** `:cite[…]`, with any brackets that directly follow it. */
export const citeDirective = /:cite(?:\[[^\]\n]*\])+/g;

/** Every ref in alphabet order, then a Fisher–Yates shuffle with mulberry32. */
function shuffledRefs(): string[] {
  const all = [];
  for (const a of alphabet) {
    for (const b of alphabet) {
      for (const c of alphabet) all.push(`${a}${b}${c}`);
    }
  }

  const random = mulberry32(shuffleSeed);
  for (let i = all.length - 1; i > 0; i--) {
    const j = Math.floor(random() * (i + 1));
    [all[i], all[j]] = [all[j], all[i]];
  }
  return all;
}

/** A small seeded PRNG returning floats in [0, 1). */
function mulberry32(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
