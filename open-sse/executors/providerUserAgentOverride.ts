import { getClaudeCodeClientVersion } from "@/shared/constants/claudeCodeClient";

const CLAUDE_CLI_UA = /^claude-cli\/(\d+)\.(\d+)\.(\d+)/;

function parseVersion(v: string): number[] {
  return v.split(".").map((n) => Number.parseInt(n, 10) || 0);
}

function isOlder(a: number[], b: number[]): boolean {
  for (let i = 0; i < 3; i++) {
    if ((a[i] ?? 0) !== (b[i] ?? 0)) return (a[i] ?? 0) < (b[i] ?? 0);
  }
  return false;
}

/**
 * Resolve the `<PROVIDER>_USER_AGENT` env override for a provider.
 *
 * Returns null when there is no override, or when the provider is `claude` and
 * the override is a `claude-cli/X.Y.Z` string older than the pinned Claude Code
 * version. A stale `.env` left over from an old `.env.example` would otherwise
 * pin the wire User-Agent below Anthropic's per-model minimum-version gate and
 * get the newest models rejected. Custom User-Agents and newer `claude-cli`
 * versions stay honored.
 */
export function resolveProviderUserAgentOverride(
  providerId: string,
  envValue: string | undefined
): string | null {
  const ua = envValue?.trim();
  if (!ua) return null;
  if (providerId.toLowerCase() !== "claude") return ua;
  const m = ua.match(CLAUDE_CLI_UA);
  if (!m) return ua;
  const pinned = parseVersion(getClaudeCodeClientVersion());
  return isOlder([Number(m[1]), Number(m[2]), Number(m[3])], pinned) ? null : ua;
}
