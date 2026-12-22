// marked-terminal ships no types, and @types/marked-terminal depends on a
// marked older than 12, which would install a second copy. This declares the
// one function `cli/chat.ts` uses.
declare module "marked-terminal" {
  import type { MarkedExtension } from "marked";

  export function markedTerminal(options?: {
    /** Rewrap paragraphs to `width`. */
    reflowText?: boolean;
    width?: number;
  }): MarkedExtension;
}
