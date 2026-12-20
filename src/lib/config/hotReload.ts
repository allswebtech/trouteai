import fs from "node:fs";
import path from "node:path";
import { SQLITE_FILE } from "@/lib/db/core";
import { getSettings } from "@/lib/db/settings";
import { isBackgroundServicesDisabled } from "@/lib/env/backgroundServices";
import { pauseWhileIdle } from "@/lib/idleState";
import { applyRuntimeSettings, type RuntimeReloadChange } from "./runtimeSettings";

const DEFAULT_POLL_INTERVAL_MS = 5_000;
const MIN_POLL_INTERVAL_MS = 1_000;

let activeCheck: Promise<void> | null = null;
let queuedSource: string | null = null;
let pollTimer: ReturnType<typeof setInterval> | null = null;
let sqliteWatcher: fs.FSWatcher | null = null;
let hotReloadStarted = false;

declare global {
  /** Set while the hot reload runs, so the server's stop can end it without loading this module. */
  var __trouteaiStopConfigHotReload: (() => void) | undefined;
}

function getPollIntervalMs() {
  const parsed = Number.parseInt(process.env.TROUTEAI_CONFIG_HOT_RELOAD_MS || "", 10);
  if (!Number.isFinite(parsed) || parsed < MIN_POLL_INTERVAL_MS) {
    return DEFAULT_POLL_INTERVAL_MS;
  }
  return parsed;
}

function isRelevantSqliteChange(filename: string | null): boolean {
  if (!filename || !SQLITE_FILE) return false;
  const baseName = path.basename(SQLITE_FILE);
  return filename === baseName || filename.startsWith(`${baseName}-`);
}

function logChanges(source: string, changes: RuntimeReloadChange[]) {
  if (changes.length === 0) return;
  console.log(
    `[HOT_RELOAD] source=${source} reloaded sections: ${changes
      .map((entry) => entry.section)
      .join(", ")}`
  );
}

async function runHotReloadCheck(source: string) {
  const settings = await getSettings();
  const changes = await applyRuntimeSettings(settings, { source });
  logChanges(source, changes);
}

function queueHotReloadCheck(source: string) {
  if (activeCheck) {
    queuedSource = source;
    return;
  }

  activeCheck = runHotReloadCheck(source)
    .catch((error) => {
      console.warn(
        `[HOT_RELOAD] Runtime config reload failed for ${source}:`,
        error instanceof Error ? error.message : error
      );
    })
    .finally(() => {
      activeCheck = null;
      if (!queuedSource) return;
      const nextSource = queuedSource;
      queuedSource = null;
      queueHotReloadCheck(nextSource);
    });
}

// Settings written through the app are applied at once (updateSettings), and the file watch
// below sees writes by another process. The poll only covers a watch that misses an event, so
// it pauses while the server is idle and checks again on the next request.
function startPollTimer(pollIntervalMs: number) {
  pollTimer = setInterval(() => {
    if (pauseWhileIdle("config-hot-reload", () => resumePolling(pollIntervalMs))) {
      if (pollTimer) clearInterval(pollTimer);
      pollTimer = null;
      return;
    }
    queueHotReloadCheck("hot-reload:poll");
  }, pollIntervalMs);
  if (typeof pollTimer === "object" && "unref" in pollTimer) {
    (pollTimer as { unref?: () => void }).unref?.();
  }
}

// The resume checks once at once, so a write made while the poll was paused (also one the file
// watch missed, or one made where the watch is unavailable) is applied when use starts again.
function resumePolling(pollIntervalMs: number) {
  if (pollTimer || stopped) return;
  queueHotReloadCheck("hot-reload:resume");
  startPollTimer(pollIntervalMs);
}

let stopped = false;

function watchSqliteFile(pollEnabled: boolean) {
  if (!SQLITE_FILE) return;
  try {
    sqliteWatcher = fs.watch(path.dirname(SQLITE_FILE), (_eventType, filename) => {
      if (isRelevantSqliteChange(typeof filename === "string" ? filename : null)) {
        queueHotReloadCheck("hot-reload:fs-watch");
      }
    });
  } catch (error) {
    console.warn(
      pollEnabled
        ? "[HOT_RELOAD] SQLite file watch unavailable, polling only:"
        : "[HOT_RELOAD] SQLite file watch unavailable and polling is off, settings apply at restart:",
      error instanceof Error ? error.message : error
    );
  }
}

export function startRuntimeConfigHotReload(options: { pollIntervalMs?: number } = {}) {
  if (hotReloadStarted) return;
  hotReloadStarted = true;
  stopped = false;
  globalThis.__trouteaiStopConfigHotReload = stopRuntimeConfigHotReload;

  const pollEnabled = !isBackgroundServicesDisabled();
  const pollIntervalMs = Math.max(
    options.pollIntervalMs || getPollIntervalMs(),
    MIN_POLL_INTERVAL_MS
  );

  if (pollEnabled) startPollTimer(pollIntervalMs);
  watchSqliteFile(pollEnabled);

  console.log(
    `[HOT_RELOAD] Runtime config hot-reload started (poll=${pollEnabled ? `${pollIntervalMs}ms` : "off"}, fsWatch=${
      sqliteWatcher ? "on" : "off"
    })`
  );

  queueHotReloadCheck("hot-reload:start");
}

/**
 * End the watch and the poll. The server's stop calls this first: closing the database changes
 * its files in the watched folder, and the check that change started read the settings and
 * opened the database again.
 */
export function stopRuntimeConfigHotReload() {
  stopped = true;
  if (globalThis.__trouteaiStopConfigHotReload === stopRuntimeConfigHotReload) {
    globalThis.__trouteaiStopConfigHotReload = undefined;
  }
  if (pollTimer) {
    clearInterval(pollTimer);
    pollTimer = null;
  }
  sqliteWatcher?.close();
  sqliteWatcher = null;
  hotReloadStarted = false;
  queuedSource = null;
  activeCheck = null;
}

export const stopRuntimeConfigHotReloadForTests = stopRuntimeConfigHotReload;
