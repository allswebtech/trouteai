/* Adapted from miuuyy/codex-chatgpt-web commit 09877fa21ffdbf20979623ef501046fc02a750d7 (MIT). */
import {
  MAX_EXACT_NON_ASCII_CHARS,
  MAX_EXACT_RUN_CHARS,
  countTextTokens,
} from "../../../../src/shared/utils/tiktokenCounter.ts";

/**
 * Token accounting for ChatGPT Web prompts.
 *
 * A character ratio is not safe here: dense JSON/base64 can contain far more tokens than prose
 * of the same length. Count with the tokenizer of the GPT-5 generation (o200k_base), through the
 * gateway's own counter.
 *
 * That counter answers with a linear estimate (about four characters per token) for text that
 * would be slow to encode exactly: long input, a long run of one character class, a lot of
 * non-ASCII text. The estimate under-counts dense text (random base64 is under 1.5 characters
 * per token), so the text is cut first into chunks the counter always encodes exactly: whole
 * pre-tokenizer pieces, at most TOKENIZER_CHUNK_CHARS characters and MAX_EXACT_NON_ASCII_CHARS
 * non-ASCII characters each, and a run longer than MAX_EXACT_RUN_CHARS counted in slices of its
 * own. A cut by these rules can split a pre-token o200k keeps whole (it joins a punctuation mark
 * with the letters after it, where PIECE_RE splits them), and the two halves can encode to one
 * token fewer than the whole, so each such cut adds one token. The sum may over-count slightly
 * but never under-counts. The work stays linear in the text length.
 */

const TOKENIZER_CHUNK_CHARS = 4_096;
const CHATGPT_TOKENIZER = { provider: "codex" } as const;
// The pre-tokenizer's piece classes (the counter's own split): letters, digits, whitespace, the rest.
const PIECE_RE = /\p{L}+|\p{N}+|\s+|[^\p{L}\p{N}\s]+/gu;
const NON_ASCII_RE = /[^\x00-\x7f]/g;
// The counter leaves image data URIs (`data:image/...;base64,...`) out of a count. A chunk is cut
// before every piece with a ";", so no chunk holds a whole data URI and every character counts.
const DATA_URI_CUT = ";";

function nonAsciiCount(text: string): number {
  return text.match(NON_ASCII_RE)?.length ?? 0;
}

/** Slices of at most `size` characters that never cut a surrogate pair. */
function* slices(text: string, size: number): Generator<string> {
  for (let start = 0; start < text.length; ) {
    let end = Math.min(start + size, text.length);
    if (end < text.length && end - start > 1) {
      const previous = text.charCodeAt(end - 1);
      if (previous >= 0xd800 && previous <= 0xdbff) end -= 1;
    }
    yield text.slice(start, end);
    start = end;
  }
}

export function estimateTokens(text: string, modelId?: string): number {
  void modelId;
  if (!text) return 0;

  let count = 0;
  let chunk = "";
  let chunkNonAscii = 0;
  const flush = () => {
    if (chunk) count += countTextTokens(chunk, CHATGPT_TOKENIZER);
    chunk = "";
    chunkNonAscii = 0;
  };

  for (const match of text.matchAll(PIECE_RE)) {
    const piece = match[0];
    if (piece.length > MAX_EXACT_RUN_CHARS) {
      flush();
      for (const slice of slices(piece, MAX_EXACT_RUN_CHARS)) {
        count += countTextTokens(slice, CHATGPT_TOKENIZER);
      }
      continue;
    }
    const pieceNonAscii = nonAsciiCount(piece);
    if (
      chunk.length + piece.length > TOKENIZER_CHUNK_CHARS ||
      chunkNonAscii + pieceNonAscii > MAX_EXACT_NON_ASCII_CHARS ||
      piece.includes(DATA_URI_CUT)
    ) {
      if (chunk) count += 1;
      flush();
    }
    chunk += piece;
    chunkNonAscii += pieceNonAscii;
  }
  flush();
  return count;
}
