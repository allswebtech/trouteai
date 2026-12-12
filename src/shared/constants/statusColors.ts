import { ciTokens } from "@trouteai/ui-kit/tokens";

/**
 * Canonical status colors — single source of truth for status HEX, mirroring our palette's
 * semantic tokens (`--ci-color-success` / `--ci-color-warning` / `--ci-color-danger`, whose
 * values are ours).
 *
 * Use these HEX values ONLY where a CSS class can't reach — canvas, ReactFlow SVG
 * strokes, or inline styles on third-party nodes. For normal DOM, prefer the Tailwind
 * utilities (`text-success`, `bg-error-bg`, …) which read the same tokens.
 */
export const STATUS_HEX = {
  success: "#16a34a",
  warning: "#d97706",
  error: "#dc2626",
  muted: "#5b6172",
  /** Human-approval gate (waiting_approval) — the kit's violet chart hue. */
  approval: ciTokens.color.chart[3],
} as const;
