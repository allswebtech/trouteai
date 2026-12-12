/**
 * OpenAI vision token estimate for an image part (used by compression telemetry).
 *
 * High-detail images are billed in 512×512 px tiles: the image is first scaled down to fit
 * within 2048×2048, then down again so that its short edge is at most 768 px. Each tile costs
 * a fixed amount on top of a per-image base. GPT-4o mini bills the same tiles at a higher rate.
 */

const TILE_PX = 512;
const FIT_MAX = 2048;
const SHORT_EDGE_MAX = 768;

const DEFAULT_RATE = { base: 85, perTile: 170 };
const MINI_4O_RATE = { base: 2833, perTile: 5667 };

function rateFor(model: string) {
  return /(^|\/)gpt-4o-mini/i.test(model) ? MINI_4O_RATE : DEFAULT_RATE;
}

/** Visual-token cost of a width×height image for `model` (high detail). */
export function openAIVisionTokens(model: string, width: number, height: number): number {
  if (!(width > 0) || !(height > 0)) return 0;
  let w = width;
  let h = height;
  const fit = Math.min(1, FIT_MAX / Math.max(w, h));
  w *= fit;
  h *= fit;
  const shrink = Math.min(1, SHORT_EDGE_MAX / Math.min(w, h));
  w *= shrink;
  h *= shrink;
  const tiles = Math.ceil(w / TILE_PX) * Math.ceil(h / TILE_PX);
  const rate = rateFor(String(model || ""));
  return rate.base + rate.perTile * tiles;
}
