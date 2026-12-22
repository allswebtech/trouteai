/**
 * Runs the usage-report scans (analyticsRows.ts) on a worker thread with its own read-only
 * connection, so GET /api/usage/analytics never holds the server's event loop. Measured on a
 * copy shaped like a busy install (about 960,000 usage rows, a 1.4 GB database): one Costs
 * overview held every other request, /v1 traffic and /healthz included, for 25 s.
 *
 * Rules:
 * - One worker, started on the first report and ended 30 s after the last; jobs run one at a
 *   time. It keeps the process alive only while a report is pending.
 * - In-process (as before) only when the worker cannot be used: an in-memory or sql.js/Bun
 *   database, no worker file, TROUTEAI_ANALYTICS_WORKER=0, or a worker that fails to start.
 * - A report that fails or runs longer than TROUTEAI_ANALYTICS_WORKER_TIMEOUT_MS (default 5
 *   minutes) in the worker is an error for that request, never a retry on the server's thread.
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { Worker } from "node:worker_threads";

import { getDbInstance } from "@/lib/db/core";
import { collectAnalyticsRows, type AnalyticsRows, type AnalyticsRowsSpec } from "./analyticsRows";
import type {
  AnalyticsRowsJob,
  AnalyticsRowsReady,
  AnalyticsRowsReply,
} from "./analyticsRowsWorker";

const IDLE_TIMEOUT_MS = 30_000;
const DEFAULT_JOB_TIMEOUT_MS = 5 * 60_000;

type Pending = {
  resolve: (rows: AnalyticsRows) => void;
  reject: (error: Error) => void;
  timer: NodeJS.Timeout;
};

let worker: Worker | null = null;
let workerFile: string | null = null;
let workerReady = false;
let nextId = 1;
let idleTimer: NodeJS.Timeout | null = null;
const pending = new Map<number, Pending>();
/** Set once a worker failed to start: later reports run in-process without trying again. */
let workerUnusable: string | null = null;

/** The worker could not be started: the caller runs the scans in-process instead. */
class WorkerStartError extends Error {}

function fileExists(candidate: string): boolean {
  // Opaque to Next's build tracer (see callLogArtifactWriter.ts).
  return Reflect.apply(fs.existsSync, fs, [candidate]) as boolean;
}

/** The bundled .js next to this module, beside the entry file or under the working folder; else the .ts source. */
export function resolveAnalyticsRowsWorker(): { workerFile: string; execArgv: string[] } | null {
  let moduleDir: string | null = null;
  try {
    moduleDir = path.dirname(fileURLToPath(import.meta.url));
  } catch {
    moduleDir = null;
  }
  const entryDir = process.argv[1] ? path.dirname(path.resolve(process.argv[1])) : process.cwd();
  const candidates = [
    moduleDir ? path.join(moduleDir, "analyticsRowsWorker.js") : null,
    path.join(entryDir, "src/lib/usage/analyticsRowsWorker.js"),
    path.resolve("src/lib/usage/analyticsRowsWorker.js"),
    moduleDir ? path.join(moduleDir, "analyticsRowsWorker.ts") : null,
    path.resolve("src/lib/usage/analyticsRowsWorker.ts"),
  ];
  for (const workerFile of candidates) {
    if (workerFile && fileExists(workerFile)) {
      return { workerFile, execArgv: workerFile.endsWith(".ts") ? ["--import", "tsx/esm"] : [] };
    }
  }
  return null;
}

function jobTimeoutMs(): number {
  const raw = Number.parseInt(process.env.TROUTEAI_ANALYTICS_WORKER_TIMEOUT_MS ?? "", 10);
  return Number.isFinite(raw) && raw > 0 ? raw : DEFAULT_JOB_TIMEOUT_MS;
}

function clearIdle(): void {
  if (idleTimer) clearTimeout(idleTimer);
  idleTimer = null;
}

function endWorker(reason: Error): void {
  const current = worker;
  worker = null;
  workerFile = null;
  workerReady = false;
  clearIdle();
  for (const [id, job] of pending) {
    clearTimeout(job.timer);
    pending.delete(id);
    job.reject(reason);
  }
  if (current) void current.terminate().catch(() => {});
}

function scheduleIdleEnd(): void {
  clearIdle();
  if (!worker || pending.size > 0) return;
  // An idle worker never keeps the process alive; runInWorker refs it again for the next report.
  worker.unref();
  idleTimer = setTimeout(
    () => endWorker(new Error("analytics worker ended while idle")),
    IDLE_TIMEOUT_MS
  );
  idleTimer.unref?.();
}

function startWorker(filePath: string): Worker {
  const resolved = resolveAnalyticsRowsWorker();
  if (!resolved) throw new WorkerStartError("analytics worker file is missing");
  // Reflect.construct keeps Next/Turbopack from reading the runtime-chosen worker path as a
  // build-time glob (see callLogArtifactWriter.ts): a plain `new Worker(path)` here made the
  // production build trace the whole tree until it ran out of memory.
  const started = Reflect.construct(Worker, [
    pathToFileURL(resolved.workerFile),
    { execArgv: resolved.execArgv, workerData: { filePath } },
  ]) as Worker;
  started.unref();
  const failStart = (why: string) => {
    if (worker !== started) return;
    endWorker(
      workerReady
        ? new Error(`analytics worker failed: ${why}`)
        : new WorkerStartError(`analytics worker did not start: ${why}`)
    );
  };
  started.on("message", (reply: AnalyticsRowsReply | AnalyticsRowsReady) => {
    if ("ready" in reply) {
      if (reply.ready) workerReady = true;
      else failStart(reply.error ?? "unknown error");
      return;
    }
    const job = pending.get(reply.id);
    if (!job) return;
    pending.delete(reply.id);
    clearTimeout(job.timer);
    if (reply.ok) job.resolve(reply.rows as AnalyticsRows);
    else job.reject(new Error(reply.error ?? "usage report failed"));
    scheduleIdleEnd();
  });
  started.on("error", (error) => failStart(error instanceof Error ? error.message : String(error)));
  started.on("exit", (code) => failStart(`exit code ${code}`));
  return started;
}

function runInWorker(filePath: string, spec: AnalyticsRowsSpec): Promise<AnalyticsRows> {
  if (worker && workerFile !== filePath) endWorker(new Error("database file changed"));
  if (!worker) {
    worker = startWorker(filePath);
    workerFile = filePath;
  }
  clearIdle();
  worker.ref();
  const id = nextId++;
  const current = worker;
  return new Promise<AnalyticsRows>((resolve, reject) => {
    const timeoutMs = jobTimeoutMs();
    const timer = setTimeout(() => {
      if (worker === current) {
        endWorker(new Error(`usage report took longer than ${Math.round(timeoutMs / 1000)} s`));
      }
    }, timeoutMs);
    timer.unref?.();
    pending.set(id, { resolve, reject, timer });
    const job: AnalyticsRowsJob = { id, spec };
    current.postMessage(job);
  });
}

/** Whether this report can run in the worker: a database file the worker can open read-only. */
function workerDatabaseFile(): string | null {
  if (process.env.TROUTEAI_ANALYTICS_WORKER === "0" || workerUnusable) return null;
  const db = getDbInstance();
  if (db.driver !== "better-sqlite3" && db.driver !== "node:sqlite") return null;
  if (!db.name || db.name === ":memory:" || !fileExists(db.name)) return null;
  return db.name;
}

/** The rows of one usage report: from the worker when it can be used, else in-process. */
export async function loadAnalyticsRows(spec: AnalyticsRowsSpec): Promise<AnalyticsRows> {
  const filePath = workerDatabaseFile();
  if (!filePath) return collectAnalyticsRows(spec);
  try {
    return await runInWorker(filePath, spec);
  } catch (error) {
    if (!(error instanceof WorkerStartError)) throw error;
    workerUnusable = error.message;
    console.warn(`[analytics] ${error.message}; usage reports run on the server's thread.`);
    return collectAnalyticsRows(spec);
  }
}

/** @internal for checks: end the worker now (pending reports fail) and forget a failed start. */
export function stopAnalyticsRowsWorkerForTests(): void {
  endWorker(new Error("analytics worker stopped"));
  workerUnusable = null;
}

/** @internal for checks: whether a worker is running and has said it is ready. */
export function analyticsRowsWorkerStateForTests(): { running: boolean; ready: boolean } {
  return { running: worker !== null, ready: workerReady };
}
