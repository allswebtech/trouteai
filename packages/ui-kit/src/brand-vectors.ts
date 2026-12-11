/**
 * The TRouteAI mark, the same drawing as public/favicon.svg (and the other app icons there):
 * a white route glyph on a rounded blue tile. Keep the two in step when the logo changes.
 */

export const BRAND_NAME = "TRouteAI";

/** The route glyph, drawn in a 960 × 960 box whose y axis runs from -960 to 0. */
export const BRAND_MARK_PATH =
  "M450-80v-200q0-48-16-79t-49-64l43-43q13 11 27.5 30t24.5 35q17-26 33.5-45t31.5-32q58-47 83.5-113.5T648-766l-90 90-42-42 162-162 162 162-42 42-90-90q5 126-24.5 198.5T585-432q-44 40-59.5 73T510-280v200h-60ZM258-636q-4-18-6.5-52.5T251-765l-89 89-42-42 162-162 162 162-42 42-90-90q-2 38-1 66.5t5 49.5l-58 14Zm84 171q-17-18-37.5-47.5T273-577l59-15q9 25 24 48t28 37l-42 42Z";

/** The glyph's own viewBox, for the glyph drawn alone. */
export const BRAND_GLYPH_VIEWBOX = "0 -960 960 960";

/** Places the glyph on the 512 × 512 tile, as in public/favicon.svg. */
export const BRAND_TILE_GLYPH_TRANSFORM = "translate(102.4 102.4) scale(0.32) translate(0 960)";

export const BRAND_TILE_RADIUS = 112;
export const BRAND_TILE_COLOR = "#2563eb";
export const BRAND_GLYPH_COLOR = "#ffffff";
