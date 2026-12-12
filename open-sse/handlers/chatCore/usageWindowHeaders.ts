/**
 * Usage-limit windows from a provider's response headers (Claude: anthropic-ratelimit-unified-*).
 * A memory update only (a DB row only when the account becomes blocked or free), so the next
 * request already skips an account whose 5h / weekly window is used up. Best-effort: a failure
 * here never fails the answer.
 */

import { applyUnifiedUsageHeaders } from "@/domain/quotaCache";
import { normalizeHeaders } from "../../utils/headers.ts";

type LoggerLike =
  | { debug?: (tag: string, msg: string) => void; warn?: (tag: string, msg: string) => void }
  | null
  | undefined;

export function recordUsageWindowHeaders(
  connectionId: string | null | undefined,
  provider: string,
  headers: Headers | null | undefined,
  log?: LoggerLike
): void {
  if (!connectionId || !headers) return;
  try {
    applyUnifiedUsageHeaders(connectionId, provider, normalizeHeaders(headers));
  } catch (err) {
    const message = `Could not read usage headers: ${err instanceof Error ? err.message : String(err)}`;
    if (log?.debug) log.debug("QUOTA", message);
    else log?.warn?.("QUOTA", message);
  }
}
