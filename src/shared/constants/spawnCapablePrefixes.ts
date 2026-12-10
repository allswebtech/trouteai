/**
 * Compile-time deny-list: route prefixes whose handlers can spawn arbitrary local
 * subprocesses (npm install, node, MITM server, python CLIs) on behalf of the
 * caller. These MUST NEVER appear in the manage-scope bypass list — regardless of
 * DB state — because reaching them from non-loopback would re-introduce the
 * GHSA-fhh6-4qxv-rpqj surface that the LOCAL_ONLY tier exists to close.
 *
 * Enforced at two layers:
 *   1. zod schema (`settingsSchemas.ts`): rejects `PATCH /api/settings` with error
 *      code `BYPASS_PREFIX_NOT_ALLOWED` if any entry in
 *      `localOnlyManageScopeBypassPrefixes` falls inside this set.
 *   2. runtime (`isLocalOnlyBypassableByManageScope` in `routeGuard.ts`): even if a
 *      malformed DB row claims a spawn-capable path is bypassable, the policy refuses.
 *
 * 🔒 This constant lives in `@/shared/constants` — a server-free leaf module — and
 * NOT in `@/server/authz/routeGuard`, on purpose. `settingsSchemas.ts` is reachable
 * from client components (dashboard onboarding wizard → validation barrel), and
 * importing it from `routeGuard.ts` dragged routeGuard's server runtime
 * (runtimeSettings → localDb → apiKeys → rateLimiter → ioredis) into the browser
 * bundle, breaking the Next CLI/client webpack build with
 * `Module not found: Can't resolve 'dns'/'net'`. Keeping the value here lets both the
 * client-safe schema and the server routeGuard import it with no server coupling.
 */
export const SPAWN_CAPABLE_PREFIXES: ReadonlyArray<string> = [
  // Spawns nothing, but reads this computer's Kiro sign-in files and saves them as an account:
  // never reachable from another machine, whatever the bypass list says.
  "/api/oauth/kiro/auto-import",
];

/**
 * True when a manage-scope bypass prefix would reach a path of `SPAWN_CAPABLE_PREFIXES`: the
 * prefix is one of them, lies under one, or is a parent of one (`/api/oauth/` reaches
 * `/api/oauth/kiro/auto-import`). The runtime check in `routeGuard.ts` refuses all three; the
 * settings schema uses this so such a prefix is refused when it is saved, not only when used.
 */
export function isSpawnCapableBypassPrefix(prefix: string): boolean {
  return SPAWN_CAPABLE_PREFIXES.some(
    (denied) => prefix === denied || prefix.startsWith(denied) || denied.startsWith(prefix)
  );
}

/**
 * The rule the settings schema applies to a bypass prefix: refused when it reaches a
 * spawn-capable path, with or without its trailing slash (`/api/oauth` is `/api/oauth/`).
 */
export function isRefusedBypassPrefix(prefix: string): boolean {
  const normalized = prefix.endsWith("/") ? prefix : `${prefix}/`;
  return isSpawnCapableBypassPrefix(prefix) || isSpawnCapableBypassPrefix(normalized);
}

/**
 * A saved list as it can be saved again: without the prefixes the schema refuses. A row saved
 * before a path joined SPAWN_CAPABLE_PREFIXES (for example `/api/oauth/`) is ignored at runtime
 * anyway; sending it back would make every save of the access page fail, even one that only turns
 * the bypass off.
 */
export function savableBypassPrefixes(prefixes: readonly string[]): string[] {
  return prefixes.filter((prefix) => !isRefusedBypassPrefix(prefix));
}
