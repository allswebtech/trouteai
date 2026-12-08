/**
 * Kiro's refusals counted by account and request size, since the gateway started, so a log reader
 * can tell whether refusals follow one account or large requests. The account is shown by its
 * first eight characters only, as in the other account log lines.
 */

const counts = new Map<string, number>();

/** The size class of a request by its estimated input tokens. */
export function kiroRequestSizeClass(inputTokens: number): string {
  if (!(inputTokens > 0)) return "unknown";
  if (inputTokens < 50_000) return "under 50k";
  if (inputTokens < 200_000) return "50k-200k";
  if (inputTokens < 500_000) return "200k-500k";
  return "500k and more";
}

/** An account as the logs show it: its first eight characters. */
export function kiroAccountTag(connectionId: unknown): string {
  return typeof connectionId === "string" && connectionId ? connectionId.slice(0, 8) : "-";
}

/**
 * Counts one refusal and returns its log line: the category, the masked account, the size class
 * and how many refusals that account and size class had since the start.
 */
export function noteKiroRefusal(
  connectionId: unknown,
  inputTokens: number,
  category: string
): string {
  const account = kiroAccountTag(connectionId);
  const size = kiroRequestSizeClass(inputTokens);
  const key = `${account}|${size}`;
  const count = (counts.get(key) || 0) + 1;
  counts.set(key, count);
  if (counts.size > 2000) counts.delete(counts.keys().next().value as string);
  return (
    `[Kiro] refusal ${category || "content filtered"} on account ${account}, request ${size}: ` +
    `${count} on this account and size since start`
  );
}

/** The counts as `account|size` to count, for tests and diagnostics. */
export function kiroRefusalCounts(): Record<string, number> {
  return Object.fromEntries(counts);
}

/** For tests only. */
export function resetKiroRefusalCounts(): void {
  counts.clear();
}
