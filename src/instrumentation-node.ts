/**
 * Node.js-only instrumentation logic.
 *
 * Separated from instrumentation.ts so that Turbopack's Edge bundler
 * does not trace into Node.js-only modules (fs, path, os, better-sqlite3, etc.)
 * and emit spurious "not supported in Edge Runtime" warnings.
 */

import { markServerReady, markServerStarting } from "@/lib/serverLifecycle";
import { isBackgroundServicesDisabled } from "@/lib/env/backgroundServices";
import { normalizeBootError } from "@/lib/instrumentationBootError";
import { isHeadless, skipInHeadless } from "@/lib/system/headless";

function getRandomBytes(byteLength: number): Uint8Array {
  const bytes = new Uint8Array(byteLength);
  globalThis.crypto.getRandomValues(bytes);
  return bytes;
}

function toBase64(bytes: Uint8Array): string {
  return btoa(String.fromCodePoint(...bytes));
}

function toHex(bytes: Uint8Array): string {
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
}

/**
 * Rename a Node process title so TRouteAI is identifiable in `ps`/`htop`
 * instead of the generic Next.js standalone server name.
 *
 * Only rewrites titles that start with "next-server", preserving any
 * trailing suffix (e.g. " (v16.2.9)"). Every other title — including one
 * that has already been renamed, or one that merely contains
 * "next-server" elsewhere — passes through unchanged. Empty/undefined-safe.
 */
export function renameProcessTitle(currentTitle: string): string {
  if (!currentTitle) return currentTitle;
  if (!currentTitle.startsWith("next-server")) return currentTitle;
  return `trouteai${currentTitle.slice("next-server".length)}`;
}

export { normalizeBootError };

// Matches sql.js's raw `throw "Database closed"` (and similarly-worded
// variants) thrown when a query runs against an already-closed WASM handle —
// typically a stale globalThis-cached adapter left over by a prior
// close/reload racing with this boot.
const TRANSIENT_DB_CLOSED_RE = /database\s*(connection\s*)?(is\s*)?closed/i;

/**
 * Initialize the SQLite singleton for boot, tolerating one transient
 * "database closed" failure by retrying once — the driverFactory
 * cache-eviction fix (`preInitSqlJs`) makes the retry create a fresh adapter
 * instead of reusing the dead one. Any other failure (or a second consecutive
 * "database closed") is re-thrown as a real `Error` via `normalizeBootError`
 * so it can never crash instrumentation with a masking TypeError — the caller
 * (`registerNodejs`) still surfaces it as a real boot failure.
 *
 * `ensureDbInitializedFn` is only for tests to inject a fake without
 * module-mocking (`node:test` does not support `mock.module` reliably here).
 */
export async function ensureDbReadyForBoot(
  ensureDbInitializedFn?: () => Promise<void>
): Promise<void> {
  const ensureDbInitialized =
    ensureDbInitializedFn ?? (await import("@/lib/db/core")).ensureDbInitialized;

  try {
    await ensureDbInitialized();
  } catch (err: unknown) {
    const normalized = normalizeBootError(err);
    if (!TRANSIENT_DB_CLOSED_RE.test(normalized.message)) {
      // Fatal, non-transient boot-time DB init failure (e.g. the entire
      // better-sqlite3 -> node:sqlite -> sql.js driver cascade failed, as on
      // Termux/Android when no SQLite driver is usable). This runs BEFORE
      // initConsoleInterceptor() is wired up, so this is the only chance to
      // get the real root cause into stdout/app.log — without it, the
      // process keeps its HTTP listener up while every DB-touching route
      // 500s forever with a permanently empty log.
      console.error("[STARTUP] Fatal: Database driver initialization failed:", normalized.message);
      throw normalized;
    }
    console.warn(
      "[STARTUP] Database was closed by a prior reload/shutdown — retrying with a fresh connection:",
      normalized.message
    );
    try {
      await ensureDbInitialized();
    } catch (retryErr: unknown) {
      const normalizedRetryErr = normalizeBootError(retryErr);
      console.error(
        "[STARTUP] Fatal: Database driver initialization failed after retry:",
        normalizedRetryErr.message
      );
      throw normalizedRetryErr;
    }
  }
}

export { isBackgroundServicesDisabled };

async function ensureSecrets(): Promise<void> {
  let getPersistedSecret = (_key: string): string | null => null;
  let persistSecret = (_key: string, _value: string): void => {};

  try {
    ({ getPersistedSecret, persistSecret } = await import("@/lib/db/secrets"));
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    console.warn(
      "[STARTUP] Secret persistence unavailable; falling back to process-local secrets:",
      msg
    );
  }

  if (!process.env.JWT_SECRET || process.env.JWT_SECRET.trim() === "") {
    const persisted = getPersistedSecret("jwtSecret");
    if (persisted) {
      process.env.JWT_SECRET = persisted;
      console.log("[STARTUP] JWT_SECRET restored from persistent store");
    } else {
      const generated = toBase64(getRandomBytes(48));
      process.env.JWT_SECRET = generated;
      persistSecret("jwtSecret", generated);
      console.log("[STARTUP] JWT_SECRET auto-generated and persisted (random 64-char secret)");
    }
  }

  if (!process.env.API_KEY_SECRET || process.env.API_KEY_SECRET.trim() === "") {
    const persisted = getPersistedSecret("apiKeySecret");
    if (persisted) {
      process.env.API_KEY_SECRET = persisted;
    } else {
      const generated = toHex(getRandomBytes(32));
      process.env.API_KEY_SECRET = generated;
      persistSecret("apiKeySecret", generated);
      console.log(
        "[STARTUP] API_KEY_SECRET auto-generated and persisted (random 64-char hex secret)"
      );
    }
  }
}

/**
 * Secure-by-default first boot: if no admin password exists yet (no stored hash, no
 * INITIAL_PASSWORD, no OIDC), generate a random one so the instance is never reachable
 * without a password. The password is written to DATA_DIR/initial-admin-password.txt
 * (mode 0600) — never to the logs — and then hashed into the database by
 * ensurePersistentManagementPasswordHash() later in the boot sequence.
 */
export async function ensureInitialAdminPassword(): Promise<void> {
  if (process.env.INITIAL_PASSWORD && process.env.INITIAL_PASSWORD.trim() !== "") return;
  try {
    const [{ getSettings }, { hasManagementPasswordConfigured }, { resolveDataDir }] =
      await Promise.all([
        import("@/lib/db/settings"),
        import("@/lib/auth/managementPassword"),
        import("@/lib/dataPaths"),
      ]);
    const settings = (await getSettings()) as Record<string, unknown>;
    if (hasManagementPasswordConfigured(settings) || settings.oidcEnabled === true) return;

    const [{ randomBytes }, fs, path] = await Promise.all([
      import("node:crypto"),
      import("node:fs"),
      import("node:path"),
    ]);
    const password = randomBytes(18).toString("base64url");
    const dataDir = resolveDataDir();
    fs.mkdirSync(dataDir, { recursive: true });
    const file = path.join(dataDir, "initial-admin-password.txt");
    fs.writeFileSync(
      file,
      `TRouteAI admin password (generated on first start):\n${password}\n\n` +
        "Sign in with it, change it in Settings → Security, then delete this file.\n",
      { mode: 0o600 }
    );
    process.env.INITIAL_PASSWORD = password;
    console.warn(
      `[SECURITY] No admin password was configured. A random password was generated and saved to ${file}`
    );
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    console.warn("[SECURITY] Could not generate an initial admin password:", msg);
  }
}

/**
 * Warm the model catalog's durable, apiKey-independent sub-caches at startup
 * so real /v1/models traffic (any client, any API key) avoids paying their
 * cold-build cost on first use. Fire-and-forget from the caller, non-fatal.
 *
 * getUnifiedModelsResponse()'s own top-level Response cache (`catalogCache`
 * in catalog.ts) is keyed by prefix/isCodex/apiKey AND has only a 1.5s TTL
 * (CATALOG_CACHE_TTL_MS — a burst-dedup window to coalesce
 * concurrent SDK/dashboard requests, not a startup-warm cache). Warming that
 * cache with an unauthenticated dummy request has essentially no lasting
 * effect: real traffic almost never arrives within 1.5s of this warmup
 * completing, regardless of whether its cache key happens to match a real
 * client's apiKey. The one genuinely durable, apiKey-independent cost in the
 * catalog build is getOpenRouterCatalog()'s 24h disk-cached network fetch
 * (src/lib/catalog/openrouterCatalog.ts) — buildUnifiedModelsResponseCore()
 * calls it unconditionally whenever an OpenRouter connection is configured,
 * decoupled from the per-key Response cache entirely, so warming it directly
 * here benefits every subsequent /v1/models request regardless of that
 * request's own apiKey. Only fetched when an OpenRouter connection actually
 * exists, so deployments that never use OpenRouter don't pay an unconditional
 * third-party network call at every boot.
 *
 * Exported (rather than left inline in registerNodejs()) so it can be unit
 * tested directly without exercising the rest of the startup sequence.
 */
export async function warmModelCatalogCache(): Promise<void> {
  try {
    const { getUnifiedModelsResponse } = await import("@/app/api/v1/models/catalog");
    await getUnifiedModelsResponse(new Request("http://127.0.0.1/v1/models"));
    console.log("[STARTUP] Model catalog cache warmed");
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    console.warn("[STARTUP] Model catalog warmup failed (non-fatal):", msg);
  }
  try {
    const [{ getProviderConnections }, { getOpenRouterCatalog }] = await Promise.all([
      import("@/lib/db/providers"),
      import("@/lib/catalog/openrouterCatalog"),
    ]);
    const openrouterConnections = await getProviderConnections({
      provider: "openrouter",
      isActive: true,
    });
    if (openrouterConnections.length > 0) {
      await getOpenRouterCatalog();
      console.log("[STARTUP] OpenRouter model catalog cache warmed");
    }
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    console.warn("[STARTUP] OpenRouter catalog warmup failed (non-fatal):", msg);
  }
}

/**
 * Enumerate existing combos whose name shadows a real model id and
 * log a startup warning. Never rejects/throws — a combo
 * named after a bare model id is the supported mechanism for per-model
 * provider fallback, so a collision here is expected in some deployments;
 * this only gives operators who hit it accidentally a signal.
 *
 * Exported (rather than left inline in registerNodejs()) so it can be unit
 * tested directly without exercising the rest of the startup sequence.
 */
export async function scanComboModelNameCollisionsAtBoot(): Promise<void> {
  try {
    const [{ getCombos }, { scanCombosForModelCollisions }] = await Promise.all([
      import("@/lib/db/combos"),
      import("@/lib/combos/modelNameCollision"),
    ]);
    const collisions = scanCombosForModelCollisions(await getCombos());
    if (collisions.length > 0) {
      console.warn(
        `[STARTUP] ${collisions.length} combo(s) share a name with a real model id — ` +
          "intentional bare-model-id fallback, but confirm each is expected: " +
          collisions.map((c) => `${c.comboName}→${c.providerId}/${c.modelId}`).join(", ")
      );
    }
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    console.warn("[STARTUP] Could not scan combos for model-name collisions (non-fatal):", msg);
  }
}

/**
 * Register bespoke + generic quota fetchers once at Node.js boot. The legacy
 * `src/sse/handlers/chat.ts` path registered these at module load, but the
 * Next.js App Router production entry (`registerNodejs`) never did, leaving
 * `quotaFetcherRegistry` empty for generic providers (antigravity, claude,
 * etc.) and causing reset-aware scoring to fall back to the 0.5 dead score.
 *
 * Each registration call is idempotent; bespoke fetchers are registered first
 * so the generic registrar skips providers that already have a dedicated
 * fetcher.
 */
export async function registerQuotaFetchers(): Promise<void> {
  // Explicit call after the import resolves. A module-load side effect invokes
  // registerQuotaFetcher while webpack is still binding that async export and
  // throws "(0 , e.Zd) is not a function", caching an empty HTTP 500 on chat.
  const { registerQuotaTrackersBatch } =
    await import("@trouteai/open-sse/services/quotaTrackersBatch.ts");
  registerQuotaTrackersBatch();

  const [
    { registerCodexQuotaFetcher },
    { registerBailianCodingPlanQuotaFetcher },
    { registerQwenTokenPlanQuotaFetcher },
    { registerCrofUsageFetcher },
    { registerDeepseekQuotaFetcher },
    { registerMoonshotQuotaFetcher, registerMoonshotFetchersForNodes },
    { registerSensenovaQuotaFetcher, registerSensenovaFetchersForNodes },
    { registerOpenrouterQuotaFetcher },
    { registerOpencodeQuotaFetcher },
    { registerGrokWebQuotaFetcher },
    { registerGenericQuotaFetchers },
  ] = await Promise.all([
    import("@trouteai/open-sse/services/codexQuotaFetcher"),
    import("@trouteai/open-sse/services/bailianQuotaFetcher"),
    import("@trouteai/open-sse/services/qwenTokenPlanQuotaFetcher"),
    import("@trouteai/open-sse/services/crofUsageFetcher"),
    import("@trouteai/open-sse/services/deepseekQuotaFetcher"),
    import("@trouteai/open-sse/services/moonshotQuotaFetcher"),
    import("@trouteai/open-sse/services/sensenovaQuotaFetcher"),
    import("@trouteai/open-sse/services/openrouterQuotaFetcher"),
    import("@trouteai/open-sse/services/opencodeQuotaFetcher"),
    import("@trouteai/open-sse/services/grokQuotaFetcher"),
    import("@trouteai/open-sse/services/genericQuotaFetcher"),
  ]);

  registerCodexQuotaFetcher();
  registerBailianCodingPlanQuotaFetcher();
  registerQwenTokenPlanQuotaFetcher();
  registerCrofUsageFetcher();
  registerDeepseekQuotaFetcher();
  registerMoonshotQuotaFetcher();
  registerSensenovaQuotaFetcher();
  try {
    const { getProviderNodes } = await import("@/lib/db/providers");
    const nodes = await getProviderNodes();
    const nodeList = (Array.isArray(nodes) ? nodes : []).map((node) => ({
      id: typeof node.id === "string" ? node.id : null,
      prefix: typeof node.prefix === "string" ? node.prefix : null,
      baseUrl: typeof node.baseUrl === "string" ? node.baseUrl : null,
    }));
    registerMoonshotFetchersForNodes(nodeList);
    registerSensenovaFetchersForNodes(nodeList);
  } catch (error) {
    console.warn("[STARTUP] Custom-node quota fetcher scan skipped:", error);
  }
  registerOpenrouterQuotaFetcher();
  registerOpencodeQuotaFetcher();
  registerGrokWebQuotaFetcher();
  registerGenericQuotaFetchers();

  console.log("[STARTUP] Quota fetchers registered");
}

/**
 * U7: fold a dashboard DB toggle for the adaptive virtual-lanes flag into
 * the process-global admission runtime's env at boot. Env-wins: no-op when the
 * operator's TROUTEAI_CHAT_VIRTUAL_LANES env var is set (the lazy runtime
 * already reads process.env correctly). The runtime reads env only at
 * construction, so this must run before the first request touches it — hence
 * awaited here, after ensureDbReadyForBoot(). Non-fatal.
 *
 * Exported (rather than inline in registerNodejs()) so it can be unit tested
 * directly without exercising the rest of the startup sequence.
 */
export async function warmAdaptiveVirtualLanesIntoRuntime(): Promise<void> {
  try {
    const { warmAdaptiveVirtualLanesIntoRuntime: warm } =
      await import("@/lib/admissionVirtualLanes");
    const materialized = await warm();
    if (materialized) {
      console.log(
        "[STARTUP] Adaptive virtual lanes flag materialized from dashboard override (#9654)"
      );
    }
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    console.warn("[STARTUP] Could not warm adaptive virtual lanes flag (non-fatal):", msg);
  }
}

/**
 * One optional boot subsystem: a feature that is NOT part of the proxy engine
 * (`/v1/*` routing, auth, quota-aware selection, token refresh) and can be
 * skipped without breaking inference. Each `start` handles its own failure
 * (non-fatal, logged) exactly like the inline inits it replaced.
 */
export interface OptionalBootSubsystem {
  name: string;
  start: () => Promise<unknown>;
}

/**
 * Optional subsystems started (in parallel) at the end of `registerNodejs()`,
 * inside the background-services block. Headless mode (`TROUTEAI_HEADLESS=1`,
 * see src/lib/system/headless.ts) skips the whole table. Proxy-engine
 * background work — token auto-refresh, connection-cooldown recovery,
 * context-window reconcile, the memory subsystems (cross-cutting: `/v1`
 * injects and queries memory) and the backup schedule — stays inline in
 * `registerNodejs()` and runs in both modes.
 */
export const OPTIONAL_BOOT_SUBSYSTEMS: ReadonlyArray<OptionalBootSubsystem> = [
  // Pricing sync: opt-in external pricing data (self-gated by PRICING_SYNC_ENABLED inside
  // initPricingSync). Non-blocking, never fatal.
  {
    name: "pricing-sync",
    start: () =>
      import("@/lib/pricingSync")
        .then((m) => m.initPricingSync())
        .catch((err: unknown) => {
          const msg = err instanceof Error ? err.message : String(err);
          console.warn("[STARTUP] Pricing sync failed to start (non-fatal):", msg);
        }),
  },
  // OpenRouter provider stats sync: provider directory + popularity enrichment
  // for the dashboard Providers page. Opt-in: it starts (an outbound fetch and a
  // daily timer) only with OPENROUTER_PROVIDER_STATS_ENABLED=true; otherwise the
  // Providers page fetches the stats on demand. Non-blocking, never fatal.
  {
    name: "openrouter-provider-stats",
    start: async () => {
      if (process.env.OPENROUTER_PROVIDER_STATS_ENABLED !== "true") return;
      await import("@/lib/catalog/openrouterProviderStats")
        .then((m) => {
          const started = m.initOpenRouterProviderStatsSync();
          if (started) console.log("[STARTUP] OpenRouter provider stats sync initialized");
        })
        .catch((err: unknown) => {
          const msg = err instanceof Error ? err.message : String(err);
          console.warn(
            "[STARTUP] OpenRouter provider stats sync failed to start (non-fatal):",
            msg
          );
        });
    },
  },
  // models.dev capability sync: opt-in via Settings > AI (self-gated by
  // settings.modelsDevSyncEnabled inside initModelsDevSync). Non-blocking, never fatal.
  {
    name: "models-dev-sync",
    start: () =>
      import("@/lib/modelsDevSync")
        .then((m) => m.initModelsDevSync())
        .catch((err: unknown) => {
          const msg = err instanceof Error ? err.message : String(err);
          console.warn("[STARTUP] models.dev sync failed to start (non-fatal):", msg);
        }),
  },
  // Arena ELO sync: model intelligence from the Arena AI leaderboard, powering the
  // Free Provider Rankings page. Opt-in (ARENA_ELO_SYNC_ENABLED, off by default): the
  // flag-off boot starts no timer and makes no request. Non-blocking, never fatal.
  {
    name: "arena-elo-sync",
    start: () =>
      import("@/lib/arenaEloSync")
        .then(async (m) => {
          const started = await m.initArenaEloSync();
          if (started) console.log("[STARTUP] Arena ELO sync initialized");
        })
        .catch((err: unknown) => {
          const msg = err instanceof Error ? err.message : String(err);
          console.warn("[STARTUP] Arena ELO sync failed to start (non-fatal):", msg);
        }),
  },
  // OpenCode free-tier Bun relay: self-gated on OPENCODE_FREE_TIER_RELAY_URL. Non-blocking,
  // never fatal.
  {
    name: "opencode-free-relay",
    start: () =>
      import("@/lib/opencodeFreeRelay")
        .then(async (m) => {
          const result = await m.startOpencodeFreeRelay();
          if (result.status !== "disabled")
            console.log(`[STARTUP] OpenCode free relay: ${result.status} ${result.detail ?? ""}`);
        })
        .catch((err: unknown) => {
          const msg = err instanceof Error ? err.message : String(err);
          console.warn("[STARTUP] OpenCode free relay failed to start (non-fatal):", msg);
        }),
  },
  // Real-time dashboard WebSocket (served on the main port at /live-ws): powers Combo Studio Live,
  // the Home live-pulse, and Live Compression. Side-effect import triggers the
  // flag-gated auto-start (TROUTEAI_ENABLE_LIVE_WS, default ON).
  {
    name: "live-dashboard-ws",
    start: () =>
      import("@/server/ws/liveServer")
        .then(() => {
          console.log("[STARTUP] Live dashboard WebSocket daemon bootstrap invoked");
        })
        .catch((err: unknown) => {
          const msg = err instanceof Error ? err.message : String(err);
          console.warn(
            "[STARTUP] Live dashboard WebSocket daemon failed to start (non-fatal):",
            msg
          );
        }),
  },
  // Host wake recovery: opt-in (TROUTEAI_WAKE_RECOVERY=1). Flushes pooled upstream sockets once
  // after the host resumes from sleep. Self-gated: the flag-off boot stays timer-free.
  {
    name: "wake-recovery",
    start: () =>
      import("@/lib/wakeRecovery")
        .then((m) => {
          if (m.startWakeRecovery()) console.log("[STARTUP] Wake recovery heartbeat started");
        })
        .catch((err: unknown) => {
          const msg = err instanceof Error ? err.message : String(err);
          console.warn("[STARTUP] Wake recovery failed to start (non-fatal):", msg);
        }),
  },
];

/**
 * Start the optional boot subsystems in parallel unless headless mode is on.
 * Resolves with the names whose `start()` resolved. `subsystems`, `env` and
 * `log` are injectable for tests (no module mocking needed).
 */
export async function startOptionalBootSubsystems(
  subsystems: ReadonlyArray<OptionalBootSubsystem> = OPTIONAL_BOOT_SUBSYSTEMS,
  {
    env = process.env,
    log = console.log,
  }: { env?: Readonly<Record<string, string | undefined>>; log?: (line: string) => void } = {}
): Promise<string[]> {
  if (isHeadless(env)) {
    log(
      `[STARTUP] Headless mode: skipping optional subsystems: ${subsystems
        .map((subsystem) => subsystem.name)
        .join(", ")}`
    );
    return [];
  }
  const results = await Promise.allSettled(subsystems.map((subsystem) => subsystem.start()));
  return subsystems
    .filter((_, index) => results[index].status === "fulfilled")
    .map((subsystem) => subsystem.name);
}

/**
 * Background jobs a user turns on. Each keeps an interval timer while it runs, so it starts at
 * boot only when the feature is already on (an idle default install keeps no timer for them).
 */
async function startOptInSchedulers(
  getSettings: () => Promise<Record<string, unknown>>
): Promise<void> {
  try {
    const settings = await getSettings();
    const [{ mergeBankedResetAutoApplySettings }, { listCodexWakeupTasks }, tickets] =
      await Promise.all([
        import("@/lib/usage/bankedResetPolicy"),
        import("@/lib/db/codexWakeups"),
        import("@/lib/db/quotaRecoveryTickets"),
      ]);
    if (mergeBankedResetAutoApplySettings(settings.bankedResetAutoApply).enabled) {
      (await import("@/lib/services/bankedResetAutoApply")).startBankedResetAutoApply();
      console.log("[STARTUP] Banked-reset auto-apply scheduler started");
    }
    const credits = settings.codexSpendExpiringResetCredits as { enabled?: unknown } | undefined;
    if (credits?.enabled === true) {
      (await import("@/lib/services/codexResetCreditAutospend")).startCodexResetCreditAutospend();
      console.log("[STARTUP] Codex reset-credit auto-spend scheduler started");
    }
    if (listCodexWakeupTasks().some((task) => task.enabled)) {
      (await import("@/lib/services/codexWakeups")).startCodexWakeups();
      console.log("[STARTUP] Codex wakeup scheduler started");
    }
    // Recovery tickets left from before the restart (interrupted or still due).
    tickets.reconcileInterruptedQuotaRecoveries();
    if (tickets.listDueQuotaRecoveryTickets(new Date(8.64e15), 1).length > 0) {
      (await import("@/lib/quota/quotaSessionRecovery")).startQuotaSessionRecovery();
      console.log("[STARTUP] Quota session recovery scheduler started");
    }
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    console.warn("[STARTUP] Could not start opt-in schedulers (non-fatal):", msg);
  }
}

export async function registerNodejs(): Promise<void> {
  markServerStarting();

  // Before anything writes a file: the data folder and every file in it for this user only.
  try {
    const [{ resolveDataDir }, { secureDataDir }] = await Promise.all([
      import("@/lib/dataPaths"),
      import("@/lib/dataDirPermissions"),
    ]);
    const secured = secureDataDir(resolveDataDir());
    if (secured.skipped === "windows") {
      console.log("[STARTUP] Data folder permissions: left to Windows");
    }
  } catch {
    // never fails the start
  }

  // Rename the process title so TRouteAI is identifiable in ps/htop instead
  // of the generic "next-server" standalone server name.
  process.title = renameProcessTitle(process.title);

  // Event-loop stall recorder: a 1 s timer, so it runs only when the operator sets
  // TROUTEAI_EVENT_LOOP_STALL_THRESHOLD_MS above 0 (an idle server keeps no timer).
  if (Number(process.env.TROUTEAI_EVENT_LOOP_STALL_THRESHOLD_MS) > 0) {
    try {
      const { startEventLoopStallRecorder } = await import("@/lib/healthzLag");
      const { getInflightCount } = await import("@trouteai/open-sse/services/requestDedup.ts");
      startEventLoopStallRecorder({ sampler: () => getInflightCount() });
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      console.warn("[STARTUP] Event loop stall recorder failed to start (non-fatal):", msg);
    }
  }

  // The inference API and `/v1/models` follow different auth settings, so warn here when the
  // server that answers `/v1/chat/completions` listens beyond this computer without a key rule.
  (await import("@/lib/startup/nonLoopbackApiKeyGuard")).warnIfInferenceServerExposed();

  // Initialize proxy fetch patch FIRST (before any HTTP requests). The patch module alone: the
  // open-sse index would also load every handler, translator and executor into the boot code's
  // own copy of the modules, which no request uses (routes load their own copy).
  await import("@trouteai/open-sse/utils/proxyFetch.ts");
  console.log("[STARTUP] Global fetch proxy patch initialized");

  // OTLP usage metrics: starts only when an exporter is configured.
  void import("@/lib/observability/usageMetrics")
    .then(({ startUsageMetrics }) => startUsageMetrics())
    .catch(() => console.warn("[STARTUP] Usage metrics failed to start"));

  // Subscribe the proxy set-aside bridge (side-effect import only) and steer the local core
  // selector off every set-aside member (idempotent registration).
  await import("@/lib/proxyEvents/proxyTransitionBridge");
  const { registerSelectorTransitionSubscriber } =
    await import("@/lib/proxySubscription/proxyTransitionSubscriber");
  registerSelectorTransitionSubscriber();

  // Register quota fetchers early so combo routing can use real quota-aware scoring.
  await registerQuotaFetchers();

  // Register local CLI and browser runtime readiness before serving auto/* requests.
  const { registerNoAuthAutoRoutingReadiness } =
    await import("@/lib/providers/noAuthAutoRoutingReadiness");
  await registerNoAuthAutoRoutingReadiness();

  // Guarantee the SQLite singleton — including a sql.js WASM pre-init when
  // both synchronous drivers (better-sqlite3, node:sqlite) are unavailable —
  // is ready before ANY other startup step reaches getDbInstance(). This
  // MUST run before ensureSecrets, clearStaleCrashCooldowns,
  // getSettings, initAuditLog below: those all reach getDbInstance()
  // transitively, and used to run ahead of this call (previously at the end
  // of this function), throwing the misleading "sql.js WASM ainda não foi
  // pré-inicializado" error for an existing DB file when both sync drivers
  // failed. ensureDbInitialized() itself is idempotent and
  // caches the singleton, so every later getDbInstance() call below is a
  // free no-op re-read of the same connection — no double-init cost.
  await ensureDbReadyForBoot();

  await ensureSecrets();
  await ensureInitialAdminPassword();
  // Keyless providers are off until the owner switches them on; an update keeps the ones an
  // existing combo already uses (once).
  try {
    const { seedEnabledNoAuthProvidersFromCombos } = await import(
      "@/sse/services/noAuthProviderSettings"
    );
    const seeded = await seedEnabledNoAuthProvidersFromCombos();
    if (seeded && seeded.length > 0) {
      console.log(`[STARTUP] Keyless providers kept on for existing combos: ${seeded.join(", ")}`);
    }
  } catch {
    // never fails the start
  }
  await Promise.all([
    import("@/lib/env/runtimeEnv").then(({ enforceWebRuntimeEnv }) => enforceWebRuntimeEnv()),
    // Warn loudly at boot if STORAGE_ENCRYPTION_KEY is missing in production.
    // Do not exit: an empty key is the documented encryption-disabled contract.
    import("@/lib/db/encryption").then(
      async ({ assertEncryptionKeyConfiguredForProduction, probeStoredSecrets }) => {
        assertEncryptionKeyConfiguredForProduction();
        // One decrypt of a stored secret: a wrong key logs once here, not once per provider.
        const { getDbInstance } = await import("@/lib/db/core");
        probeStoredSecrets(getDbInstance());
      }
    ),
    import("@/lib/usage/migrations"),
    import("@/lib/consoleInterceptor").then(({ initConsoleInterceptor }) =>
      initConsoleInterceptor()
    ),
  ]);

  // Clear stale transient connection cooldowns persisted from an unclean crash.
  // A crash mid-burst can leave far-future `rate_limited_until` values in the DB
  // that cause every connection to be skipped by getProviderCredentials(), making
  // all subsequent requests time out at Bottleneck's maxWaitMs (120 s default).
  // Terminal states (banned / expired / credits_exhausted) are intentionally kept.
  try {
    const { clearStaleCrashCooldowns } = await import("@/lib/db/providers");
    const { cleared } = clearStaleCrashCooldowns();
    if (cleared > 0) {
      console.log(
        `[STARTUP] Cleared ${cleared} stale transient connection cooldown(s) from prior crash`
      );
    }
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    console.warn("[STARTUP] Could not clear stale crash cooldowns (non-fatal):", msg);
  }

  await scanComboModelNameCollisionsAtBoot();
  try {
    const { warnProviderPrefixCollisionsAtBoot } =
      await import("@/lib/providers/providerPrefixCollision");
    await warnProviderPrefixCollisionsAtBoot();
  } catch {
    console.warn("[STARTUP] Could not scan provider-prefix collisions (non-fatal).");
  }
  await warmAdaptiveVirtualLanesIntoRuntime();

  const [
    { initGracefulShutdown },
    { initApiBridgeServer },
    { startBackgroundRefresh },
    { startProviderLimitsSyncScheduler },
    { getSettings },
    { applyRuntimeSettings },
    { startRuntimeConfigHotReload },
    { startSpendBatchWriter },
    { registerDefaultGuardrails },
    { ensurePersistentManagementPasswordHash },
  ] = await Promise.all([
    import("@/lib/gracefulShutdown"),
    import("@/lib/apiBridgeServer"),
    import("@/domain/quotaCache"),
    import("@/shared/services/providerLimitsSyncScheduler"),
    import("@/lib/db/settings"),
    import("@/lib/config/runtimeSettings"),
    import("@/lib/config/hotReload"),
    import("@/lib/spend/batchWriter"),
    import("@/lib/guardrails"),
    import("@/lib/auth/managementPassword"),
  ]);

  // Proxy health scheduler (auto-removes dead proxies on interval)
  await import("@/lib/proxyHealth/scheduler");

  // Free-proxy auto-sync scheduler (re-fetches free-proxy sources on interval).
  // Optional: skipped in headless mode (src/lib/system/headless.ts).
  if (!skipInHeadless("free-proxy-sync")) {
    await import("@/lib/freeProxyProviders/scheduler");
  }

  initGracefulShutdown();
  initApiBridgeServer();
  startSpendBatchWriter();
  registerDefaultGuardrails();
  console.log("[STARTUP] Spend batch writer started");
  console.log("[STARTUP] Guardrail registry initialized");
  // Request-path gate (not a background service): with "auto-apply banked resets" off it
  // defers to the per-account autoLimitReset toggle, so behavior is unchanged.
  const { registerClaudeSessionResetPolicy } = await import("@/lib/usage/claudeSessionResetPolicy");
  registerClaudeSessionResetPolicy();
  if (!isBackgroundServicesDisabled()) {
    startBackgroundRefresh();
    console.log("[STARTUP] Quota cache background refresh started");
    startProviderLimitsSyncScheduler();
    console.log("[STARTUP] Provider limits sync scheduler started");
    const { startQuotaAutoPing } = await import("@/lib/services/quotaAutoPing");
    startQuotaAutoPing();
    console.log("[STARTUP] Quota auto-ping scheduler started (opt-in, no-op until enabled)");
    await startOptInSchedulers(getSettings);
    const { initBatchProcessor } = await import("@trouteai/open-sse/services/batchProcessor");
    initBatchProcessor();
    console.log("[STARTUP] Batch processor started");
  }

  try {
    const [
      { migrateCodexConnectionDefaultsFromLegacySettings },
      { startSessionAccountAffinityCleanup },
      { seedDefaultModelAliases },
    ] = await Promise.all([
      import("@/lib/providers/codexConnectionDefaults"),
      import("@/lib/db/sessionAccountAffinity"),
      import("@/lib/modelAliasSeed"),
    ]);
    let settings = await getSettings();
    const passwordState = await ensurePersistentManagementPasswordHash({
      logger: console,
      settings,
      source: "startup",
    });
    settings = passwordState.settings;
    const runtimeChanges = await applyRuntimeSettings(settings, { force: true, source: "startup" });
    if (runtimeChanges.length > 0) {
      console.log(
        `[STARTUP] Runtime settings hydrated: ${runtimeChanges
          .map((entry) => entry.section)
          .join(", ")}`
      );
    }

    // Restore Global System Prompt into in-memory config
    if (settings.systemPrompt) {
      const { setSystemPromptConfig } = await import("@trouteai/open-sse/services/systemPrompt.ts");
      setSystemPromptConfig(settings.systemPrompt);
      console.log("[STARTUP] Global System Prompt restored from settings");
    }

    // Restore the proxy-level Thinking-Budget config. It lives in
    // `settings.thinkingBudget` and is NOT covered by applyRuntimeSettings, so
    // without this the dashboard mode (auto/custom/adaptive) silently reverts to
    // the passthrough default on every restart. Previously this was only wired into
    // the unused `server-init.ts`, so it never ran in production.
    const { hydrateThinkingBudgetConfig } =
      await import("@trouteai/open-sse/services/thinkingBudget.ts");
    if (hydrateThinkingBudgetConfig(settings)) {
      console.log("[STARTUP] Thinking-Budget config restored from settings");
    }

    // Restore the Task-Aware Smart Routing config. It lives in
    // `settings.taskRouting` (written as a JSON string by PUT /api/settings/task-routing)
    // and is NOT covered by applyRuntimeSettings, so without this the feature silently
    // reverts to disabled + the default model map on every restart. Same shape as the
    // Thinking-Budget restore above; must live here, not in the unused server-init.ts.
    // Restore the operator's CLI client-version overrides: an in-memory map on the request
    // path that no settings write reaches at cold boot.
    const { hydrateCliVersionOverrides } =
      await import("@trouteai/open-sse/config/cliVersions.ts");
    if (hydrateCliVersionOverrides(settings)) {
      console.log("[STARTUP] CLI client-version overrides restored from settings");
    }

    const { hydrateTaskRoutingConfig } =
      await import("@trouteai/open-sse/services/taskAwareRouter.ts");
    if (hydrateTaskRoutingConfig(settings)) {
      console.log("[STARTUP] Task-Aware Routing config restored from settings");
    }

    const seededModelAliases = await seedDefaultModelAliases();
    console.log(
      `[STARTUP] Model alias seed: applied=${seededModelAliases.applied.length}, skipped=${seededModelAliases.skipped.length}, removed=${seededModelAliases.removed.length}, failed=${seededModelAliases.failed.length}`
    );
    startSessionAccountAffinityCleanup();

    const migration = await migrateCodexConnectionDefaultsFromLegacySettings();
    if (migration.migrated) {
      console.log(
        `[STARTUP] Migrated Codex connection defaults for ${migration.updatedConnectionIds.length} connection(s)`
      );
    }

    startRuntimeConfigHotReload();
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    console.warn("[STARTUP] Could not restore runtime settings:", msg);
  }

  // open-sse handlers renew OAuth tokens through a registered refresher, make SSRF-guarded
  // calls through the registered safe outbound fetch and resolve DotHoosh model formats through
  // a registered lookup: all three must be in place before the first request.
  await import("@/sse/services/tokenRefresh");
  await import("@/shared/network/safeOutboundFetch");
  await import("@/lib/providerModels/dothoosh");

  // Proactively start the credential-health sweep at boot so stale web-session
  // connections (cookies that expired overnight) get re-probed and recovered on
  // startup — instead of staying red until the first real request lazily imports
  // the on-demand credentialGate. Idempotent; self-disables via
  // TROUTEAI_DISABLE_CREDENTIAL_HEALTH_CHECK and its cadence is tunable via
  // CREDENTIAL_HEALTH_CHECK_INTERVAL. NOTE: this MUST live here (the real Next.js
  // instrumentation startup), NOT in the unused src/server-init.ts.
  try {
    const { initCredentialHealthCheck } = await import("@/lib/credentialHealth/scheduler");
    const started = initCredentialHealthCheck();
    console.log(
      started
        ? "[STARTUP] Credential health scheduler started"
        : "[STARTUP] Credential health scheduler disabled"
    );
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    console.warn("[STARTUP] Could not start credential health scheduler:", msg);
  }

  try {
    const { initAuditLog, cleanupExpiredLogs } = await import("@/lib/compliance/index");
    initAuditLog();
    console.log("[COMPLIANCE] Audit log table initialized");

    const cleanup = await cleanupExpiredLogs();
    if (
      cleanup.deletedUsage ||
      cleanup.deletedCallLogs ||
      cleanup.deletedProxyLogs ||
      cleanup.deletedRequestDetailLogs ||
      cleanup.deletedAuditLogs ||
      cleanup.deletedMcpAuditLogs
    ) {
      console.log("[COMPLIANCE] Expired log cleanup:", cleanup);
    }
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    console.warn("[COMPLIANCE] Could not initialize audit log:", msg);
  }

  // A sample of the gateway's own memory in the log every 5 minutes (unref'd timer).
  try {
    const { startMemorySampler } = await import("@/lib/memorySample");
    startMemorySampler();
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    console.warn("[STARTUP] Could not start the memory sample:", msg);
  }

  // Periodic retention cleanup (usage, proxy logs, quota snapshots, ...): first run
  // after 30 s, then every 6 h; timers are unref'd.
  try {
    const { startCleanupScheduler } = await import("@/lib/db/cleanup");
    startCleanupScheduler();
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    console.warn("[STARTUP] Could not start cleanup scheduler:", msg);
  }

  // Storage-configured scheduled VACUUM: registers the timer from
  // Settings > System & Storage and persists lastVacuumAt for the UI.
  try {
    const { initVacuumScheduler } = await import("@/lib/db/vacuumScheduler");
    initVacuumScheduler();
    console.log("[STARTUP] Scheduled VACUUM initialized");
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    console.warn("[STARTUP] Could not initialize vacuum scheduler (non-fatal):", msg);
  }

  // Warm the model catalog's durable, apiKey-independent sub-caches — see
  // warmModelCatalogCache() for why the top-level Response cache alone doesn't
  // deliver this. Fire-and-forget, non-fatal. A server nobody uses yet is idle,
  // so the warm-up runs beside the first request instead of at boot: an unused
  // server then makes no outbound call and does not hold the memory the build
  // of the full model list takes.
  const { runUnlessIdle } = await import("@/lib/idleState");
  runUnlessIdle("model-catalog-warmup", warmModelCatalogCache);

  if (!isBackgroundServicesDisabled()) {
    // All services are independent — run in parallel for faster cold start.
    await Promise.allSettled([
      import("@trouteai/open-sse/services/autoRefreshDaemon")
        .then((m) => m.autoRefreshDaemon.start())
        .catch((err: unknown) => {
          const msg = err instanceof Error ? err.message : String(err);
          console.warn("[STARTUP] Auto-refresh daemon failed to start (non-fatal):", msg);
        }),

      // Proactive connection-cooldown recovery: re-validate connections whose
      // transient `rate_limited_until` window has elapsed OUTSIDE the request hot path,
      // so the first request after a cooldown does not pay the probe latency.
      import("@/lib/quota/connectionRecovery")
        .then((m) => m.initConnectionRecoveryScheduler())
        .catch((err: unknown) => {
          const msg = err instanceof Error ? err.message : String(err);
          console.warn("[STARTUP] Connection recovery scheduler failed to start (non-fatal):", msg);
        }),

      // Context-window self-correction: periodically reconcile provider-declared
      // windows (from /models discovery) into auto:discovery overrides. Never fatal.
      import("@/lib/contextWindowResolver")
        .then((m) => m.startContextWindowReconcile())
        .catch((err: unknown) => {
          const msg = err instanceof Error ? err.message : String(err);
          console.warn("[STARTUP] context-window reconcile failed to start (non-fatal):", msg);
        }),

      // Optional subsystems (dashboard socket, catalog enrichment, ...): skipped entirely in
      // headless mode, see OPTIONAL_BOOT_SUBSYSTEMS.
      startOptionalBootSubsystems(),
    ]);
  }

  // Loading the dispatcher registers the open-sse refresh-failure alert.
  await import("@/lib/webhookDispatcher").catch(() =>
    console.warn("[STARTUP] Webhook dispatcher failed to load")
  );
  await import("@/lib/webhooks/webhookQueue")
    .then(({ startWebhookDeliveryWorker }) => startWebhookDeliveryWorker())
    .catch(() => console.warn("[STARTUP] Webhook delivery worker failed to start"));

  markServerReady();
}
