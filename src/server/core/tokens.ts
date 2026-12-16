import { Tiktoken } from "js-tiktoken/lite";
import cl100kBase from "js-tiktoken/ranks/cl100k_base";

/**
 * Turns text into the token ids an embedding model reads, and back.
 *
 * `decode` never fails: bytes that don't form a whole UTF-8 character become
 * U+FFFD. A caller cutting a token list must check the cut itself (the
 * splitter compares the decoded text with the original).
 */
export type Tokenizer = {
  encode(text: string): number[];
  decode(tokens: number[]): string;
};

/** The one embedding model Daphne uses; it reads `cl100k_base` tokens. */
const embeddingModelWithCl100k = "text-embedding-3-large";

let cl100k: Tokenizer | null = null;

/**
 * The tokenizer of an embedding model, or null for a model Daphne doesn't
 * know. Token counts are only meaningful with the model's own tokenizer: the
 * splitter's limits and the embedding API's limits are both in its tokens.
 */
export function tokenizerFor(embeddingModel: string): Tokenizer | null {
  if (embeddingModel !== embeddingModelWithCl100k) return null;

  // Building the encoder parses about 100,000 ranks, so it happens once.
  cl100k ??= createTokenizer(new Tiktoken(cl100kBase));

  return cl100k;
}

function createTokenizer(tiktoken: Tiktoken): Tokenizer {
  return {
    // Special tokens such as "<|endoftext|>" are ordinary text in a document.
    // By default the library throws on them; empty lists encode them as text.
    encode: (text) => tiktoken.encode(text, [], []),
    decode: (tokens) => tiktoken.decode(tokens),
  };
}
