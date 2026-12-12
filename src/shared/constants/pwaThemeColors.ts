/**
 * Page background per colour scheme: our palette's page background (`--color-bg` of
 * src/app/globals.css, light and dark), the one mirror of it in code. It feeds the
 * server-rendered `theme-color` tags and the web manifest, and the live `theme-color` that
 * THEME_BOOT_SCRIPT and the theme store set for the active mode (src/shared/utils/themeColorMeta.ts).
 */
export const PWA_THEME_COLORS = {
  light: "#f6f7fb",
  dark: "#0d0f17",
} as const;
