/**
 * 3-tier route guard constants and helpers.
 *
 * Tier 1 — LOCAL_ONLY: accessible only from loopback. These routes spawn
 *   child processes; exposing them to non-local traffic is a known CVE class
 *   (GHSA-fhh6-4qxv-rpqj). Blocked unconditionally regardless of auth state.
 *
 *   Carve-out: paths matching the live manage-scope bypass list (DB-stored,
 *   read via `getAuthzBypassSnapshot()`) MAY also be accessed from
 *   non-loopback if and only if the request carries an API key with the
 *   `manage` scope (or an authenticated dashboard session — see
 *   `policies/management.ts`). The bypass is opt-in per prefix and can be
 *   killed globally via the `localOnlyManageScopeBypassEnabled` setting.
 *   Unauthenticated requests to bypassable paths are still rejected with
 *   403 LOCAL_ONLY.
 *
 * Tier 2 — ALWAYS_PROTECTED: auth is always required, even when
 *   requireLogin=false. Covers destructive / irreversible operations.
 *
 * Tier 3 — MANAGEMENT (default): auth required, but bypassed when
 *   requireLogin=false (existing behaviour).
 */

import { getAuthzBypassSnapshot } from "@/lib/config/runtimeSettings";
import {
  SPAWN_CAPABLE_PREFIXES,
  SPAWN_CAPABLE_PATTERNS,
  isSpawnCapableBypassPrefix,
} from "@/shared/constants/spawnCapablePrefixes";

const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "::1"]);

export const LOCAL_ONLY_API_PREFIXES: ReadonlyArray<string> = [
  // CLI tool routes: each one finds or health-checks the tool's binary on this computer
  // (getCliRuntimeStatus -> a child process) or writes its config files here. Exact entries:
  // a whole "/api/cli-tools/" prefix would also lock the routes that start no process (apply,
  // backups, config, guide-settings, hermes-agent-settings, keys, logs, openclaw/auto-order).
  "/api/cli-tools/runtime/",
  "/api/cli-tools/all-statuses",
  "/api/cli-tools/status",
  "/api/cli-tools/detect", // runs each tool's binary with --version and `which`
  "/api/cli-tools/omp-settings",
  "/api/cli-tools/letta-settings",
  "/api/cli-tools/grok-build-settings",
  "/api/cli-tools/forge-settings",
  "/api/cli-tools/jcode-settings",
  "/api/cli-tools/qwen-settings",
  "/api/cli-tools/claude-settings",
  "/api/cli-tools/cline-settings",
  "/api/cli-tools/codewhale-settings",
  "/api/cli-tools/codex-settings",
  "/api/cli-tools/crush-settings",
  "/api/cli-tools/deepseek-tui-settings",
  "/api/cli-tools/droid-settings",
  "/api/cli-tools/kilo-settings",
  "/api/cli-tools/openclaw-settings",
  "/api/cli-tools/pi-settings",
  "/api/cli-tools/smelt-settings",
  "/api/cli-tools/codex-profiles", // PUT only (LOCAL_ONLY_API_METHODS): rebuilds the catalog and reloads the Codex daemon
  "/api/headroom/start", // starts the headroom proxy (a Python process)
  "/api/headroom/stop", // signals that process
  "/api/discovery/", // provider scanner: outbound probes from this computer; no manage-scope bypass
  "/api/copilot/", // the dashboard's own model driver; a remote caller may get it only through the bypass list
  "/api/issue-agent/", // the issue triage runner works on this computer
  "/api/providers/devin-cli-agentic/auth-status", // GET spawns `devin auth status` via getDevinAgenticAuthStatus() (src/lib/providers/devinAgenticAuthStatus.ts) — RCE-via-tunnel surface (Hard Rules). Narrow-scoped like /api/providers/cursor/agent-availability.
  "/api/cli-tools/whycodes-settings", // spawns via getCliRuntimeStatus() to detect the `whycodes` CLI install (Hard Rules)
  "/api/db-backups/exportAll", // spawns tar for export archive
  "/api/db/health", // runManagedDbHealthCheck() forks native diagnostics into a child process via healthCheckRunner.ts (Hard Rules)
  "/api/jobs", // JobRegistry control (enable/disable/run-now) + run history - runtime job administration, loopback-only (Hard Rules)
  "/api/jobs/", // sub-paths: /api/jobs/:id/{runs,enable,disable,run-now} (the bare `/api/jobs` above matches the list route; this matches children)
  "/api/oauth/cursor/auto-import", // spawns `execFile("which", ["cursor"])` to verify a local Cursor install before importing creds — RCE-via-tunnel surface. Specific path only: the rest of /api/oauth/ is normal management auth (dashboard session or manage-scope key).
  "/api/oauth/kiro/auto-import", // reads this computer's own Kiro sign-in files (kiro-cli data.sqlite3, ~/.aws/sso/cache): only someone at this computer may import them. Specific path only, like the Cursor one above.
  "/api/resilience/connections", // Per-account resilience state. Spawns nothing, so it is in the default manage-scope bypass list below: a remote caller needs an authenticated dashboard session or a manage-scope key, and an anonymous one still gets 403. NOTE: prefix matching also gates future /api/resilience/connections-* paths.
  // Dashboard HTML stays out of this list: a reverse proxy is not loopback, so
  // gating the page logged the session out. The JSON API above stays local-only.
  "/api/providers/agy-auth/apply-local", // spawns `secret-tool` through detectLocalAgyTokenRaw() and reads host-local token files (Hard Rules). Exact entry on purpose: the sibling import, import-bulk and zip-extract routes only parse what the request carries, and tunnel-served dashboards use them.
  "/api/providers/cursor/agent-availability", // credential-free dashboard-nudge check: spawns `cursor-agent status --format json` via checkCursorAgentAvailability()/getCachedCursorAgentAvailability() (src/lib/cursor/renewal.ts) — RCE-via-tunnel surface (Hard Rules). Narrow-scoped like /login and /refresh-cursor, not the whole /api/providers/ tree. Placed under /api/providers/ rather than /api/oauth/ because /api/oauth/ is PUBLIC-classified and never reaches this LOCAL_ONLY gate.
];

/**
 * LOCAL_ONLY routes whose spawn-capable segment sits AFTER a dynamic path
 * parameter, so a flat prefix in `LOCAL_ONLY_API_PREFIXES` cannot target them
 * without over-broadening (e.g. locking the entire `/api/providers/` subtree,
 * which remote dashboards legitimately use for provider CRUD). These are matched
 * by regex instead against the concrete resolved path — which is already
 * `request.nextUrl.pathname` (see `runAuthzPipeline`/`classifyRoute`), the
 * SAME string Next.js's own file-based router uses to resolve the `[id]`
 * dynamic segment, so there is no decode/normalization mismatch between what
 * this regex sees and what actually gets dispatched to the route handler.
 *
 *   - `POST /api/providers/{id}/login` launches a headful Playwright Chromium
 *     (a child process) to drive a web-cookie login. Loopback enforcement must
 *     happen unconditionally before any auth check, so a
 *     leaked JWT via tunnel cannot trigger a browser spawn.
 *   - `POST /api/providers/{id}/refresh-cursor` nudges `cursor-agent`
 *     (`--list-models`/`status`, via `src/lib/cursor/renewal.ts`) as part of
 *     a manual Cursor session renewal attempt — the same RCE-via-tunnel
 *     surface (Hard Rules). The rest of `/api/providers/`,
 *     including the generic `/refresh` route, intentionally stays
 *     remote-reachable — only this Cursor-specific spawn-capable path is
 *     gated, matching the `/login` precedent's narrow-scoping rationale.
 */
export const LOCAL_ONLY_API_PATTERNS: ReadonlyArray<RegExp> = [
  /^\/api\/providers\/[^/]+\/login\/?$/,
  /^\/api\/providers\/volcengine-plan\/connect(\/.*)?$/, // manual headful flow + session-based phone/SMS auto-login (both spawn Playwright)
  /^\/api\/providers\/[^/]+\/refresh-cursor\/?$/,
  /^\/api\/providers\/[^/]+\/chatgpt-web-codex-doctor\/?$/,
  // S-01: spawn(bin, ["acp", "--agent-type", "summarizer"], …) in
  // src/lib/providers/validation/webProvidersB.ts:535 — fixed binary list + fixed argv (not
  // caller-controlled RCE) but Hard Rules still require loopback enforcement before
  // any auth check.
  //
  // S-01: spawn-capable branch of /api/providers/{validate,import,bulk} is
  // gated INSIDE each route (allowLocalSpawn from the trusted peer-locality header,
  // shape), not by a path pattern — a blanket LOCAL_ONLY regex here locked
  // remote/reverse-proxied dashboards (docker + nginx deployments) out of key
  // validation for EVERY provider while only the devin CLI-key fallback can spawn.
  // The routes must keep threading allowLocalSpawn; see
  // tests/unit/authz/route-guard-providers-spawn-local-only.test.ts.
  // S-01 second hop is deliberately NOT a path pattern: /api/providers/{id}/models
  // resolves `{id}` to an arbitrary CONNECTION id, and the spawn
  // (src/lib/providerModels/cursorAgent.ts:17, via fetchCursorAgentModels) only runs on the
  // `provider === "cursor"` branch of that route. A `[^/]+/models` pattern would lock remote
  // model discovery for EVERY provider — the over-broadening the /login precedent above
  // exists to avoid. Instead the route gates the spawn on the trusted peer-locality header,
  // mirroring cursorAgentImage.ts (see the guard in src/app/api/providers/[id]/models/route.ts).
];

// `SPAWN_CAPABLE_PREFIXES` / `SPAWN_CAPABLE_PATTERNS` (the spawn-capable
// deny-lists) now live in the server-free leaf module
// `@/shared/constants/spawnCapablePrefixes` so that client-reachable
// validation schemas can import them without pulling this module's server
// runtime (runtimeSettings → localDb → ioredis) into the browser bundle.
// Imported above for the runtime check in `isLocalOnlyBypassableByManageScope`;
// re-exported here so existing `@/server/authz/routeGuard` importers keep working.
export { SPAWN_CAPABLE_PREFIXES, SPAWN_CAPABLE_PATTERNS };

/**
 * Compile-time default of the manage-scope bypass list. Kept as an exported
 * constant so the Settings inventory page (and audit code) can render the
 * "available bypassable prefixes" choices independent of current DB state.
 *
 * The RUNTIME decision in `isLocalOnlyBypassableByManageScope` does NOT
 * consult this constant — it reads `getAuthzBypassSnapshot().prefixes`,
 * which is hot-reloaded on every settings PATCH.
 */
export const LOCAL_ONLY_MANAGE_SCOPE_BYPASS_PREFIXES: ReadonlyArray<string> = [
  // Read-only JSON behind Resilience > Connections. Without it the page can never
  // load on a remote dashboard (managed instance, tunnel, reverse proxy).
  "/api/resilience/connections",
];

export const ALWAYS_PROTECTED_API_PATHS: ReadonlyArray<string> = [
  "/api/providers/health-autopilot/actions",
  "/api/settings/database",
  // Full-database export/import: a credential dump and an irreversible replace.
  // Must stay authenticated even under requireLogin=false, for the same reason
  // /api/settings/database already does. isAlwaysProtectedPath matches on a path
  // boundary, so this covers export, exportAll and import. (GHSA-mghq-58h3-qcqj)
  "/api/db-backups",
  // Legacy siblings of /api/db-backups left out of the mghq fix: export-json
  // dumps every stored credential and import-json irreversibly replaces
  // settings/connections, and both handlers only gate on isAuthRequired() —
  // which is false under requireLogin=false. (GHSA-v7g9-7f55-5g46)
  "/api/settings/export-json",
  "/api/settings/import-json",
  // Selective provider-account transfer: export hands out the selected accounts'
  // credentials (passphrase-sealed) and import writes connections. Same tier as
  // the -json siblings above; the prefix covers catalog/export/preview/import.
  "/api/settings/transfer",
  // Settings backup: export hands out the accounts and keys (sealed) and import writes them.
  "/api/settings/backup",
  // Bulk log export: call_logs carries prompts and responses, proxy_logs carries
  // client/public IPs, and the handler only calls requireManagementAuth() with no
  // alwaysRequireAuth. Found sweeping the GHSA-5926-2w35-7h4q class.
  "/api/logs/export",
  // Imports the host's local Antigravity login (token files, Linux keyring through
  // `secret-tool`). Same family as the {claude,codex}-auth/apply-local pattern below;
  // a plain path because it carries no dynamic segment. Also LOCAL_ONLY above, for
  // the spawn; this entry keeps auth mandatory for loopback callers under
  // requireLogin=false.
  "/api/providers/agy-auth/apply-local",
  // GET spreads every provider_connections row verbatim, so the lazy-decrypt
  // proxy returns each connection's apiKey / accessToken / refreshToken /
  // idToken in plaintext, and the route has no auth call of its own. Left on the
  // fail-open MANAGEMENT tier it served all of them anonymously under
  // requireLogin=false (GHSA-qxg2-rm3h-4cxp). The dashboard consumers send the
  // session cookie, so ALWAYS_PROTECTED keeps them working through a tunnel.
  "/api/providers/client",
  // Log export destinations: a destination is a caller-chosen BigQuery project with its
  // own service account, and /[id]/run ships call_logs (prompts, responses, key names)
  // into it. Same data as /api/logs/export above; the prefix covers destinations, their
  // run/test children, status and types.
  "/api/log-export",
  // Stop and restart end the process: never for an anonymous caller, even with login off.
  "/api/shutdown",
  "/api/restart",
  // Relay tokens: POST mints a reusable inference credential and shows it once, GET lists
  // them, the [id] child edits or revokes one. Issuing a credential needs a signed-in caller
  // even with login off; the prefix covers the [id] routes.
  "/api/relay/tokens",
  // CLI tool config writers and the key list. apply, guide-settings and hermes-agent-settings
  // point a CLI on this computer at a caller-chosen base URL and key; backups restores such a
  // config; codex-profiles writes auth.json and config.toml for the Codex CLI; keys hands the
  // operator every API key in plain text. With login off they would be anonymous.
  "/api/cli-tools/apply",
  "/api/cli-tools/guide-settings",
  "/api/cli-tools/hermes-agent-settings",
  "/api/cli-tools/backups",
  "/api/cli-tools/codex-profiles",
  "/api/cli-tools/keys",
];

/**
 * ALWAYS_PROTECTED routes whose path carries a dynamic segment, so the plain
 * exact/prefix list above cannot express them: a `/api/providers/` prefix would
 * hard-gate the entire provider surface and break every keyless local-first
 * install. Mirrors LOCAL_ONLY_API_PATTERNS.
 *
 * The Claude/Codex OAuth export routes return the connection's raw
 * access_token / refresh_token (and the Codex id_token) and gate only on
 * `requireManagementAuth(request)` with no `alwaysRequireAuth`, which fails open
 * under requireLogin=false (GHSA-5926-2w35-7h4q). They are the siblings that
 * both GHSA-mghq-58h3-qcqj and GHSA-v7g9-7f55-5g46 missed.
 */
export const ALWAYS_PROTECTED_API_PATTERNS: ReadonlyArray<RegExp> = [
  // `export` hands the caller the raw token; `apply-local` writes it into the
  // host's CLI config (~/.codex/auth.json and the Claude equivalent). The second
  // does not disclose the credential, but "anonymous" is still the wrong
  // audience for it. ALWAYS_PROTECTED rather than LOCAL_ONLY on purpose: it
  // closes the anonymous hole without breaking an operator driving the dashboard
  // through a tunnel.
  /^\/api\/providers\/[^/]+\/(claude|codex)-auth\/(export|apply-local)\/?$/,
];

export function isLoopbackHost(hostHeader: string | null): boolean {
  if (!hostHeader) return false;
  let host = hostHeader.trim();
  if (host.startsWith("[")) {
    // IPv6 literal: [::1] or [::1]:port
    const bracketEnd = host.indexOf("]");
    host = bracketEnd >= 0 ? host.slice(1, bracketEnd) : host.slice(1);
  } else if ((host.match(/:/g) || []).length === 1) {
    // IPv4 / hostname with a single :port — strip it. A bare IPv6 address
    // ("::1", "::ffff:127.0.0.1") has multiple colons and must stay intact
    // (splitting on ":" would mangle it to "" and miss the loopback match).
    host = host.split(":")[0];
  }
  host = host.replace(/^::ffff:/i, "");
  return LOOPBACK_HOSTS.has(host.toLowerCase());
}

/**
 * Classify a resolved peer IP into the locality tiers the authz layer cares
 * about. `null`/unknown → "remote" (fail closed). Used by the pipeline to stamp
 * a trusted locality marker that route handlers read without re-deriving it
 * from the spoofable Host header.
 */
export function classifyHostLocality(ip: string | null): "loopback" | "lan" | "remote" {
  if (!ip) return "remote";
  if (isLoopbackHost(ip)) return "loopback";
  if (isPrivateLanHost(ip)) return "lan";
  return "remote";
}

/**
 * Private-LAN ranges (RFC 1918 IPv4 + IPv6 ULA/link-local). Matched against the
 * real socket peer address (NOT the spoofable Host header), so a public-internet
 * client — which presents a public source IP — never matches.
 */
const PRIVATE_LAN_PATTERNS: ReadonlyArray<RegExp> = [
  /^10\.\d{1,3}\.\d{1,3}\.\d{1,3}$/,
  /^100\.(6[4-9]|[78]\d|9\d|1[01]\d|12[0-7])\.\d{1,3}\.\d{1,3}$/,
  /^192\.168\.\d{1,3}\.\d{1,3}$/,
  /^172\.(1[6-9]|2\d|3[01])\.\d{1,3}\.\d{1,3}$/,
  /^f[cd][0-9a-f]{2}:/i, // IPv6 ULA fc00::/7
  /^fe80:/i, // IPv6 link-local
];

/**
 * True when the peer address is a private-LAN address. Used to widen the
 * LOCAL_ONLY tier to a trusted private network (for
 * a LAN-deployed instance). Loopback-only surfaces that do NOT use this (e.g.
 * the CLI-token path) remain strictly loopback.
 */
export function isPrivateLanHost(hostHeader: string | null): boolean {
  if (!hostHeader) return false;
  let host = hostHeader.trim();
  if (host.startsWith("[")) {
    const bracketEnd = host.indexOf("]");
    host = bracketEnd >= 0 ? host.slice(1, bracketEnd) : host.slice(1);
  }
  host = host.replace(/^::ffff:/i, "");
  // Strip :port only for IPv4 / hostname (a lone colon); leave IPv6 intact.
  if ((host.match(/:/g) || []).length === 1) host = host.split(":")[0];
  host = host.toLowerCase();
  return PRIVATE_LAN_PATTERNS.some((re) => re.test(host));
}

/**
 * Paths that are LOCAL_ONLY for all write methods but may be accessed from
 * non-loopback clients when the request method is GET, HEAD, or OPTIONS.
 *
 * Rule: a path belongs here only when the read methods perform NO child-process
 * spawn for a non-local caller and expose NO privileged mutation — only the write
 * methods do. A read handler that probes the host for loopback/LAN callers must
 * gate that probe at its call site on `getRequestPeerLocality()`.
 *
 * Current exemptions: none.
 */
export const LOCAL_ONLY_API_GET_EXEMPTIONS: ReadonlySet<string> = new Set([]);

/** Safe HTTP methods that can be exempted for read-only paths. */
const SAFE_METHODS = new Set(["GET", "HEAD", "OPTIONS"]);

/**
 * LOCAL_ONLY paths that are local-only for some methods only; the other methods are judged
 * by the tiers below (codex-profiles: GET and POST only read and store a profile, PUT reloads
 * the Codex daemon).
 */
const LOCAL_ONLY_API_METHODS: ReadonlyMap<string, ReadonlySet<string>> = new Map([
  ["/api/cli-tools/codex-profiles", new Set(["PUT"])],
]);

/**
 * Returns true when `path` is a local-only route that must be blocked from
 * non-loopback / non-LAN callers.
 *
 * @param path    Normalized request path (e.g. "/api/db-backups/exportAll").
 * @param method  Optional HTTP method. When provided and the method is a safe
 *                read-only method (GET/HEAD/OPTIONS) AND the path exactly
 *                matches an entry in `LOCAL_ONLY_API_GET_EXEMPTIONS`, this
 *                function returns false — i.e. the path is NOT local-only for
 *                that specific safe method.  With no method argument (e.g.
 *                from security-scan scripts that test paths without a method),
 *                the function returns true (safe default) to preserve the
 *                conservative classification used by `check-route-guard-membership`.
 */
export function isLocalOnlyPath(path: string, method?: string): boolean {
  // Method-aware GET exemption: only exact-match paths in the exemption set
  // are eligible; prefix/wildcard matching is intentionally NOT used to avoid
  // accidentally opening sub-paths of a spawn-capable route.
  if (method && SAFE_METHODS.has(method.toUpperCase()) && LOCAL_ONLY_API_GET_EXEMPTIONS.has(path)) {
    return false;
  }
  const scopedMethods = LOCAL_ONLY_API_METHODS.get(path.replace(/\/$/, ""));
  if (method && scopedMethods) return scopedMethods.has(method.toUpperCase());
  return (
    LOCAL_ONLY_API_PREFIXES.some((p) => path === p || path.startsWith(p)) ||
    LOCAL_ONLY_API_PATTERNS.some((re) => re.test(path))
  );
}

/**
 * Runtime predicate consulted by the management policy on every non-loopback
 * request to a LOCAL_ONLY path. Reads the live snapshot:
 *   - returns false if the global kill-switch is off
 *     (`localOnlyManageScopeBypassEnabled === false`),
 *   - returns true iff `path` matches one of the live bypass prefixes AND
 *     that prefix does not overlap `SPAWN_CAPABLE_PREFIXES` /
 *     `SPAWN_CAPABLE_PATTERN_ANCESTORS` (defence-in-depth: the zod schema and
 *     the snapshot loader already reject spawn-capable entries, but a
 *     malformed DB row should not be able to grant a bypass).
 *
 * O(1) (no I/O, no async). Hot-reload SLA: <50 ms — satisfied structurally.
 */
export function isLocalOnlyBypassableByManageScope(path: string): boolean {
  // Precise, unconditional early-deny for regex-matched spawn-capable routes
  // (e.g. /api/providers/{id}/login, /api/providers/{id}/refresh-cursor).
  // Unlike the flat-prefix defence-in-depth check below, this has the
  // concrete resolved `path` already, so it's an exact match — no
  // reachability heuristics needed.
  if (SPAWN_CAPABLE_PATTERNS.some((re) => re.test(path))) return false;

  const snapshot = getAuthzBypassSnapshot();
  if (!snapshot.enabled) return false;
  return snapshot.prefixes.some((p) => {
    // Defence-in-depth: reject a bypass prefix that is the same as, child of,
    // OR PARENT of any spawn-capable prefix (or pattern ancestor). The parent
    // case catches e.g. `/api/cli-tools/` (parent of `/api/cli-tools/runtime/`)
    // — a request to `/api/cli-tools/runtime/foo` would otherwise satisfy
    // `path.startsWith(p)` and reach the spawn-capable surface without a
    // loopback check. `normalizeAuthzBypass` already drops these entries when
    // the snapshot is built; this re-check covers any other snapshot writer.
    if (isSpawnCapableBypassPrefix(p)) return false;
    return path === p || path.startsWith(p);
  });
}

export function isAlwaysProtectedPath(path: string): boolean {
  return (
    ALWAYS_PROTECTED_API_PATHS.some((p) => path === p || path.startsWith(p)) ||
    ALWAYS_PROTECTED_API_PATTERNS.some((re) => re.test(path))
  );
}
