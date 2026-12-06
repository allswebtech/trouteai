// The success lines of Settings > Storage for an import and a restore. Kept apart from the page so
// a check can call them: what the answer adds (where the previous key was kept, a key put back)
// must reach the notice, not only the counts.
type T = (key: string, values?: Record<string, unknown>) => string;
type Answer = Record<string, unknown>;

const counts = (data: Answer) => ({
  connections: data.connectionCount,
  nodes: data.nodeCount,
  combos: data.comboCount,
  apiKeys: data.apiKeyCount,
});

export function importSuccessMessage(t: T, data: Answer): string {
  const line = t("importSuccess", counts(data));
  return typeof data.note === "string" && data.note.trim() ? `${line} ${data.note.trim()}` : line;
}

export function restoreSuccessMessage(t: T, data: Answer): string {
  const parts = [t("restoreSuccess", counts(data))];
  if (data.keyRestored === true) parts.push(t("restoreKeyRestored"));
  if (data.keptKeyNotUsed === "key-set-outside-server-env") parts.push(t("restoreKeptKeyNotUsed"));
  const unreadable = Number(data.unreadableAccounts) || 0;
  if (unreadable > 0) parts.push(t("restoreUnreadable", { count: unreadable }));
  return parts.join(" ");
}

/** "warning" when accounts still cannot be opened or the kept key was not used; else "success". */
export function storageNoticeType(data: Answer): "warning" | "success" {
  return (Number(data.unreadableAccounts) || 0) > 0 || !!data.keptKeyNotUsed
    ? "warning"
    : "success";
}
