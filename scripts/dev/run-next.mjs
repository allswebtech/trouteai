#!/usr/bin/env node

import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import next from "next";

// Footprint note: `--max-old-space-size` only takes effect at LAUNCH (V8 ignores
// it at runtime via setFlagsFromString), so the heap cap that keeps idle RSS low
// is passed by the start commands (package.json "start", sixpanel.json) and by
// bin/trouteai.mjs (re-runs itself with 35% of RAM, 512-4096 MB, TROUTEAI_MAX_HEAP_MB overrides),
// not here. app.cjs cannot set the heap flag itself; for a capped panel run, use the
// startup command `node --max-old-space-size=256 app.cjs` (as sixpanel.json does).
import { bootstrapEnv } from "../build/bootstrap-env.mjs";
import { resolveRuntimePorts, withRuntimePortEnv } from "../build/runtime-env.mjs";
import { createTrouteaiWsBridge } from "./v1-ws-bridge.mjs";
import { createResponsesWsProxy } from "./responses-ws-proxy.mjs";
import { createClientWork } from "./client-work.mjs";
import { ensurePeerStampToken, stampPeerIp } from "./peer-stamp.mjs";
import { stampPeerIpKeepingBridgeStamp } from "./ws-peer-forward.mjs";
import methodGuard from "./http-method-guard.cjs";
import headResponseGuard from "./head-response-guard.cjs";
import h2cUpgradeGuard from "./h2c-upgrade-guard.cjs";
import { attachRequestStreamGuards, installProcessCrashGuard } from "./httpClientAbortGuard.mjs";
import { ensureNativeSqlite } from "./ensure-native-sqlite.mjs";
import { isTurbopackCacheCorruption, purgeAllTurbopackCaches } from "./turbopackCacheHeal.mjs";
import { randomUUID } from "node:crypto";
import { getMainServerTimeoutConfig } from "./main-server-timeouts.mjs";
import { normalizeBasePath } from "../build/normalizeBasePath.mjs";
import { applyTerminalLogLevel, wantsInfoLogs } from "./terminalLog.mjs";
import { displayHost, resolveListenHosts } from "./listen-hosts.mjs";
import { stripApiTrailingSlash } from "./api-path.mjs";
import { addEventStreamProxyHeaders } from "./event-stream-headers.mjs";
import { ensureCliTokenFile } from "./cli-token-file.mjs";

const { maybeHandleDisallowedMethod } = methodGuard;
const { handleH2cUpgrade, withH2cUpgradeGuard } = h2cUpgradeGuard;

// Node 25+ exposes a localStorage getter on the server that prints an
// ExperimentalWarning on first access unless --localstorage-file is given.
// Replace the accessor (without calling it) with undefined, as on older Node.
const hasLocalStorageFile = [...process.execArgv, process.env.NODE_OPTIONS || ""].some((arg) =>
  arg.includes("--localstorage-file")
);
if (!hasLocalStorageFile) {
  for (const key of ["localStorage", "sessionStorage"]) {
    const desc = Object.getOwnPropertyDescriptor(globalThis, key);
    if (desc && desc.configurable && typeof desc.get === "function") {
      Object.defineProperty(globalThis, key, {
        value: undefined,
        configurable: true,
        writable: true,
        enumerable: false,
      });
    }
  }
}

// Mirrors src/shared/utils/wsPath.ts::deriveLiveWsPath.
function deriveLiveWsPath(publicUrl) {
  if (!publicUrl || !/^wss?:\/\//.test(publicUrl)) return "/live-ws";
  try {
    const { pathname } = new URL(publicUrl);
    return pathname && pathname !== "/" ? pathname : "/live-ws";
  } catch {
    return "/live-ws";
  }
}
const { wrapRequestListenerWithHeadResponseGuard } = headResponseGuard;

// Add check for conflicting app/ directory
const rootAppDir = path.join(process.cwd(), "app");
if (fs.existsSync(rootAppDir) && fs.statSync(rootAppDir).isDirectory()) {
  console.error("\x1b[31m[FATAL ERROR]\x1b[0m Next.js App Router conflict detected!");
  console.error(`A root-level 'app/' directory was found at: ${rootAppDir}`);
  console.error("This conflicts with the 'src/app/' directory on Windows environments.");
  console.error("Next.js will serve 404s for all pages because it prefers the root 'app/' folder.");
  console.error("Please rename or delete the root 'app/' directory before starting TRouteAI.\n");
  process.exit(1);
}

const mode = process.argv[2] === "start" ? "start" : "dev";
const dev = mode === "dev";

// Report a broken better-sqlite3 install with a repair hint before bootstrap touches the DB.
if (dev) {
  ensureNativeSqlite();
}

const bootstrappedEnv = bootstrapEnv({
  // Production terminals only get bootstrap notes when APP_LOG_LEVEL asks for details.
  showInfo: (env) => dev || wantsInfoLogs(env.APP_LOG_LEVEL),
});
const runtimePorts = resolveRuntimePorts(bootstrappedEnv);
const mergedEnv = withRuntimePortEnv(bootstrappedEnv, runtimePorts);

for (const [key, value] of Object.entries(mergedEnv)) {
  if (value !== undefined) {
    process.env[key] = value;
  }
}

// The command token for `trouteai key create` (cli-token-file.mjs). A failure here only stops
// that command from working, never the server.
try {
  ensureCliTokenFile(process.env.DATA_DIR);
} catch (error) {
  console.warn(
    `[WARN] Could not create the command token in ${process.env.DATA_DIR} (${error?.code || error?.message}); "trouteai key create" will not work.`
  );
}

// Production: keep the terminal to warnings and errors unless APP_LOG_LEVEL asks for more.
if (!dev) {
  applyTerminalLogLevel(process.env.APP_LOG_LEVEL);
}

// The mergedEnv copy above pulls NODE_ENV straight from `.env`, and an older `.env`
// may still contain `NODE_ENV=production`. Next's programmatic `next()`
// entry (unlike the `next` CLI) trusts that value verbatim, so `npm run dev`
// would boot the dev bundler with NODE_ENV=production. That desyncs Next's
// webpack CSS pipeline and `src/app/globals.css` reaches webpack's JS parser
// instead of PostCSS — failing as `Module parse failed: Unexpected character
// '@'` on the `@import "tailwindcss"` line. Force NODE_ENV to track the run
// mode, exactly like the `next` CLI does.
process.env.NODE_ENV = dev ? "development" : "production";
process.env.TROUTEAI_INTERNAL_SCHEME = "http";

const { dashboardPort } = runtimePorts;
// Only this computer (127.0.0.1 and ::1) unless HOST says otherwise; see listen-hosts.mjs.
const listen = resolveListenHosts(process.env.HOST);
const hostname = listen.primary;
// The address this server binds, for the startup warning about an anonymous /v1 open to the
// network (src/lib/startup/nonLoopbackApiKeyGuard.ts).
process.env.TROUTEAI_BOUND_HOST = hostname;
// Turbopack by default in dev (matches the Next 16 CLI default and the production
// build default in build-next-isolated.mjs); TROUTEAI_USE_TURBOPACK=0 is the
// webpack escape hatch. Bun has no Turbopack native bindings, so it always uses webpack.
const isBun = Boolean(process.versions.bun);
const useTurbopack = dev && mergedEnv.TROUTEAI_USE_TURBOPACK !== "0" && !isBun;
process.env.TROUTEAI_WS_BRIDGE_SECRET ||= randomUUID();
// Per-process secret used to prove the trusted peer-IP stamp came from this
// server (read by the authz middleware in the same process). See peer-stamp.mjs.
ensurePeerStampToken();

// Next 16 picks Turbopack by default in dev. Passing `turbopack: false` to the
// programmatic next() entry is *not* enough on its own:
//   - parseBundlerArgs (node_modules/next/dist/lib/bundler.js) sees no positive
//     bundler flag and falls back to `process.env.TURBOPACK = 'auto'`.
//   - next-dev-server.js then reads `process.env.TURBOPACK` directly and
//     starts Turbopack regardless of the option we passed.
// Force webpack by both passing `webpack: true` and clearing the env var.
if (!useTurbopack) {
  delete process.env.TURBOPACK;
}
// Without an httpServer, Next attaches its own "upgrade" listener to the server of the first
// request it handles, and that listener ends the socket of every upgrade on an app route
// (/v1/ws, /v1/responses) while the bridges below are still answering it. So Next gets a server
// that never listens, and onUpgrade hands the other upgrades to that same handler of Next.
const nextUpgradeSink = http.createServer();
function createNextApp() {
  return next({
    dev,
    dir: process.cwd(),
    hostname,
    port: dashboardPort,
    turbopack: useTurbopack,
    webpack: !useTurbopack,
    httpServer: nextUpgradeSink,
  });
}

// Request activity for src/lib/idleState.ts: background jobs pause while nothing uses the
// server and resume on the next request. Created before Next starts, so the jobs started at boot
// see it; no request yet means the server is idle until its first request.
const activityState = (globalThis.__trouteaiActivity ||= { lastRequestAt: 0, inFlight: 0 });
// A client's real work only, for an updater's quiet moment (client-work.mjs, the ready route).
const clientWork = createClientWork();
globalThis.__trouteaiClientWork = clientWork.state;

let nextApp = createNextApp();

// Best-effort self-heal for a corrupted Turbopack persistent dev cache:
// on Windows an mmap of an SST cache file can fail ("os error 1455" / paging
// file too small), which Turbopack surfaces as a misleading module-resolve
// error. This is an UPSTREAM Turbopack cache-corruption bug — not our code.
// When `prepare()` rejects with that signature we purge the cache and retry
// ONCE. Caveat: the failure often surfaces as a runtime overlay rather than a
// `prepare()` rejection, so this cannot always intercept it — the reliable
// remedy remains manually deleting `.build/next/**/cache/turbopack`.
async function prepareWithHeal() {
  try {
    await nextApp.prepare();
  } catch (error) {
    const detail =
      error instanceof Error ? `${error.message}\n${error.stack ?? ""}` : String(error);
    if (!useTurbopack || !isTurbopackCacheCorruption(detail)) throw error;
    console.warn(
      "[Next] Turbopack dev cache looks corrupted (Windows mmap / os error 1455 — known upstream bug). Purging and retrying once…"
    );
    const removed = purgeAllTurbopackCaches();
    for (const dir of removed) console.warn(`[Next] purged Turbopack cache: ${dir}`);
    nextApp = createNextApp();
    await nextApp.prepare();
    console.warn("[Next] Turbopack dev cache purged; startup retry succeeded.");
  }
}

async function start() {
  // A client that drops its connection (navigation, hot reload, a cancelled fetch) makes Node
  // emit "aborted" / ECONNRESET on the request stream; with no listener that would end the whole
  // server. Those errors are logged and dropped; any other uncaught error still ends the process.
  installProcessCrashGuard();

  await prepareWithHeal();

  const requestHandler = nextApp.getRequestHandler();
  // The handler Next's own listener runs: dev hot reload, and it ends an upgrade on a page path.
  // getUpgradeHandler() is only the page server's, which does nothing outside dev.
  const upgradeHandler =
    typeof nextApp.upgradeHandler === "function"
      ? nextApp.upgradeHandler
      : nextApp.getUpgradeHandler();
  const responsesWsProxy = createResponsesWsProxy({
    baseUrl: `http://127.0.0.1:${dashboardPort}`,
    bridgeSecret: process.env.TROUTEAI_WS_BRIDGE_SECRET,
    // A Responses socket that passed its sign-in is a client's work while it stays open.
    onSession: (socket) => clientWork.hold(socket),
  });
  // Live dashboard WebSocket (src/server/ws/liveServer.ts) is served on the main port at this
  // path; the handler is registered on globalThis by the live server at boot.
  const liveWsPath = `${normalizeBasePath(process.env.TROUTEAI_BASE_PATH)}${deriveLiveWsPath(
    process.env.NEXT_PUBLIC_LIVE_WS_PUBLIC_URL
  )}`;
  const wsBridge = createTrouteaiWsBridge({
    baseUrl: `http://127.0.0.1:${dashboardPort}`,
  });

  // In-flight request counter shared with the graceful-shutdown drain
  // (src/lib/gracefulShutdown.ts reads globalThis.__trouteaiShutdown.activeRequests
  // in waitForDrain()). Tracked at the HTTP-server level so it covers EVERY
  // request including streaming SSE — res "close" fires when the stream ends
  // or the client disconnects, so a long-lived completion is counted the whole
  // time and the drain waits for it. Same global shape the .ts module creates;
  // we ensure it here because the server may start before instrumentation runs.
  const shutdownState = (globalThis.__trouteaiShutdown ||= {
    init: false,
    shuttingDown: false,
    activeRequests: 0,
  });
  const basePath = normalizeBasePath(process.env.TROUTEAI_BASE_PATH);
  // Health probes come every few seconds from hosting panels and do not count as use. The ready
  // probe reports inFlight and idleMs, so counting it would make every poll see itself in flight.
  const healthProbePaths = new Set(["/healthz", "/api/health/ping", "/api/health/ready"]);
  const isHealthProbePath = (pathname) => {
    let p = pathname.replace(/\/+$/, "") || "/";
    if (basePath && (p === basePath || p.startsWith(`${basePath}/`))) {
      p = p.slice(basePath.length) || "/";
    }
    return healthProbePaths.has(p);
  };
  const requestListener = wrapRequestListenerWithHeadResponseGuard((req, res) => {
    attachRequestStreamGuards(req, res);
    if (maybeHandleDisallowedMethod(req, res)) return;
    req.url = stripApiTrailingSlash(req.url, basePath);
    addEventStreamProxyHeaders(res);
    // Stamp the real TCP peer IP before Next sees the request, so the authz
    // middleware can decide LOCAL_ONLY locality without trusting the Host header. A WebSocket
    // bridge's loopback call keeps the stamp of the upgrade it serves (ws-peer-forward.mjs).
    stampPeerIpKeepingBridgeStamp(req);
    // Its ticket, for the authz pipeline to count it as a client's work after the sign-in.
    clientWork.track(req, res);
    shutdownState.activeRequests++;
    const isHealthProbe = isHealthProbePath((req.url || "/").split("?")[0]);
    if (!isHealthProbe) {
      activityState.inFlight++;
      activityState.lastRequestAt = Date.now();
      if (typeof activityState.wake === "function") activityState.wake();
    }
    let counted = true;
    const release = () => {
      if (counted) {
        counted = false;
        shutdownState.activeRequests--;
        if (!isHealthProbe) {
          activityState.inFlight--;
          activityState.lastRequestAt = Date.now();
        }
      }
    };
    res.on("close", release);
    res.on("finish", release);
    return requestHandler(req, res);
  });
  // One server per listen address (127.0.0.1 and ::1 by default), all with the same handlers.
  // withH2cUpgradeGuard: a request that offers only a cleartext HTTP/2 upgrade (the JDK HTTP
  // client of JetBrains IDEs) is answered in HTTP/1.1 instead of being sent to the upgrade
  // listener, which has nothing for it and would close the socket without an answer.
  const servers = listen.hosts.map(() => http.createServer(withH2cUpgradeGuard(), requestListener));
  // Node's http.Server default keepAliveTimeout (5_000ms) races pooled
  // keep-alive HTTP clients that idle longer than that between requests (e.g.
  // the JVM java.net.http.HttpClient used by JetBrains AI Assistant), which
  // reuse a socket the server already tore down and get 0 response bytes back.
  // Raise both timeouts well above any realistic client idle-pool
  // window, mirroring src/lib/apiBridgeServer.ts's pattern.
  const mainServerTimeouts = getMainServerTimeoutConfig();
  for (const server of servers) {
    server.keepAliveTimeout = mainServerTimeouts.keepAliveTimeoutMs;
    server.headersTimeout = mainServerTimeouts.headersTimeoutMs;
    // TCP keep-alive probes find a client that vanished without closing (a sleeping laptop, a
    // dropped network) while a long answer streams to it; 0 turns them off.
    if (mainServerTimeouts.tcpKeepAliveInitialDelayMs > 0) {
      server.on("connection", (socket) => {
        socket.setKeepAlive(true, mainServerTimeouts.tcpKeepAliveInitialDelayMs);
      });
    }
  }
  const onUpgrade = async (server, req, socket, head) => {
    // A Node version without shouldUpgradeCallback (older 22 and 24 releases) delivers the h2c-only
    // request here: it goes back to the HTTP/1.1 path (counted there, not here).
    if (handleH2cUpgrade(server, req, socket, head)) return;
    // An open WebSocket (a live dashboard page, a Responses session) is use for the background
    // jobs for as long as it stays open; the client-work count takes only a signed-in Responses
    // socket (onSession above).
    activityState.inFlight++;
    activityState.lastRequestAt = Date.now();
    if (typeof activityState.wake === "function") activityState.wake();
    socket.once("close", () => {
      activityState.inFlight--;
      activityState.lastRequestAt = Date.now();
    });
    // The bridges pass this stamp on, so the upgrade's real TCP peer decides the IP list.
    stampPeerIp(req);
    try {
      const pathname = (req.url || "/").split("?")[0];
      if (pathname === liveWsPath && typeof globalThis.__trouteaiLiveWsUpgrade === "function") {
        globalThis.__trouteaiLiveWsUpgrade(req, socket, head);
        return;
      }
      const responsesWsHandled = await responsesWsProxy.handleUpgrade(req, socket, head);
      if (responsesWsHandled) return;
      const handled = await wsBridge.handleUpgrade(req, socket, head);
      if (handled) return;
      await upgradeHandler(req, socket, head);
    } catch (error) {
      if (!socket.destroyed) {
        socket.destroy(error instanceof Error ? error : undefined);
      }
      console.error("[WS] Upgrade handling failed:", error);
    }
  };
  for (const server of servers) {
    server.on("upgrade", (req, socket, head) => onUpgrade(server, req, socket, head));
  }

  const closeServers = () =>
    Promise.all(servers.map((server) => new Promise((resolve) => server.close(() => resolve()))));

  // Single shutdown owner: src/lib/gracefulShutdown.ts (registered by Next
  // instrumentation in this same process) owns the SIGINT/SIGTERM/SIGHUP
  // handlers and runs the full drain sequence. We only hand it the server +
  // Next close handles via globalThis (the .mjs runner cannot import the .ts
  // module). Registering our own signal handlers too would race its sequence
  // and call process.exit() before in-flight requests finish draining.
  globalThis.__trouteaiServerHandles = {
    closeServer: closeServers,
    closeNext: () => nextApp.close(),
    closeConnections: () => {
      for (const server of servers) server.closeAllConnections?.();
    },
  };

  // Fallback only: if graceful shutdown never registered (e.g. instrumentation
  // failed to load), still exit cleanly on a signal instead of hanging.
  const fallbackShutdown = async (signal) => {
    if (globalThis.__trouteaiShutdown?.init) return; // owner present → let it run
    try {
      await closeServers();
      await nextApp.close();
    } catch (error) {
      console.error("[SHUTDOWN] Failed during signal:", signal, error);
    } finally {
      process.exit(0);
    }
  };
  process.on("SIGINT", () => void fallbackShutdown("SIGINT"));
  process.on("SIGTERM", () => void fallbackShutdown("SIGTERM"));

  const primaryError = await listenOn(servers[0], listen.hosts[0]);
  if (primaryError) {
    console.error("[FATAL] Next custom server failed:", primaryError);
    process.exit(1);
  }
  servers[0].on("error", (error) => {
    console.error("[FATAL] Next custom server failed:", error);
    process.exit(1);
  });
  for (let index = 1; index < servers.length; index++) {
    const host = listen.hosts[index];
    const error = await listenOn(servers[index], host);
    if (!error) {
      servers[index].on("error", (later) => {
        console.warn(`[WARN] The listener on ${host} failed: ${later?.message || later}`);
      });
      continue;
    }
    // A computer without IPv6 has no ::1; 127.0.0.1 still serves "localhost" there.
    if (error.code === "EADDRNOTAVAIL" || error.code === "EAFNOSUPPORT") continue;
    console.warn(
      `[WARN] Could not also listen on ${host} port ${dashboardPort} (${error.code || error.message}); use http://127.0.0.1:${dashboardPort}`
    );
  }

  if (!dev) {
    process.stdout.write(
      `  ✓ TRouteAI is ready, listening on http://${displayHost(hostname)}:${dashboardPort}\n`
    );
    return;
  }
  const bundler = useTurbopack ? "turbopack" : "webpack";
  console.log(
    `[Next] ${mode} server listening on http://${displayHost(hostname)}:${dashboardPort} (${listen.hosts.join(", ")}, ${bundler})`
  );
}

/** Listen on one address; resolves with the error instead of throwing it. */
function listenOn(server, host) {
  return new Promise((resolve) => {
    const onError = (error) => {
      server.off("listening", onListening);
      resolve(error);
    };
    const onListening = () => {
      server.off("error", onError);
      resolve(null);
    };
    server.once("error", onError);
    server.once("listening", onListening);
    server.listen(dashboardPort, host);
  });
}

start().catch((error) => {
  console.error("[FATAL] Failed to start Next custom server:", error);
  process.exit(1);
});
