import { BRAND_MARK_PATH } from "../brand-vectors";

/* The brand mark for the loaders: our route glyph (public/favicon.svg). The artwork places the mark
   by its centre at (119, 119) in a 160-unit box; BRAND_PATH_TRANSFORM fits the glyph's 960 box there. */
export const BRAND_PATHS = [BRAND_MARK_PATH];
export const BRAND_PATH_TRANSFORM = "translate(39 199) scale(0.16666667)";
export const clamp = (v: number) => Number.isFinite(v) ? Math.max(0, Math.min(1, v)) : 0;
export const mix = (a: number, b: number, t: number) => a + (b - a) * t;
export const phase = (t: number, a: number, b: number) => {
  const x = clamp((t - a) / (b - a));
  return x*x*x*(x*(6*x-15)+10);
};
