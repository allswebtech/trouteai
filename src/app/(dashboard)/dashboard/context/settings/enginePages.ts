/**
 * Engines with a page of their own under /dashboard/context/<id>. The settings panel links an
 * engine's id only when it is here; the other engines are configured on the panel alone.
 */
export const ENGINE_PAGE_IDS: ReadonlySet<string> = new Set([
  "session-dedup",
  "ccr",
  "lite",
  "rtk",
  "headroom",
  "caveman",
  "aggressive",
  "ultra",
]);
