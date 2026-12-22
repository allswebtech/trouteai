/**
 * Worker thread for the usage-report scans (analyticsRows.ts). It opens the database file
 * read-only on its own connection and answers one job at a time, so a report over a large
 * `usage_history` never holds the server's own event loop.
 *
 * The read-only connection is installed as this thread's database handle BEFORE the query
 * modules load, so `getDbInstance()` inside them returns it at once: this thread never opens,
 * migrates or writes the database. All queries of one job run in one read transaction (one
 * snapshot), as they did back to back on the server's thread. A database file replaced at the
 * same path (a restore) is opened again for the next job.
 *
 * Bundled by scripts/build/bundleWorkers.mjs; started by analyticsRowsClient.ts, which waits
 * for the first "ready" message before it counts the worker as started.
 */
import fs from "node:fs";
import { parentPort, workerData } from "node:worker_threads";

import { tryOpenSync } from "../db/adapters/driverFactory";
import type { SqliteAdapter } from "../db/adapters/types";
import { setDbInstance } from "../db/singleton";
import type { AnalyticsRowsSpec } from "./analyticsRows";

export type AnalyticsRowsJob = { id: number; spec: AnalyticsRowsSpec };
/** `ok` with the rows, or not `ok` with the error message. */
export type AnalyticsRowsReply = { id: number; ok: boolean; rows?: unknown; error?: string };
/** Sent once at start: `ready`, or not `ready` with the reason. */
export type AnalyticsRowsReady = { ready: boolean; error?: string };

const filePath = String((workerData as { filePath?: unknown } | null)?.filePath ?? "");
let connection: { db: SqliteAdapter; ino: number } | null = null;

function fileIdentity(): number {
  return fs.statSync(filePath).ino;
}

function openReadOnly(): SqliteAdapter {
  const ino = fileIdentity();
  if (connection && connection.db.open && connection.ino === ino) return connection.db;
  if (connection) {
    try {
      connection.db.close();
    } catch {
      /* the old handle is dropped either way */
    }
  }
  const db = tryOpenSync(filePath, { readonly: true, fileMustExist: true, timeout: 5000 });
  if (!db) throw new Error("No SQLite driver could open the database read-only");
  db.pragma("query_only = ON");
  setDbInstance(db);
  connection = { db, ino };
  return db;
}

const message = (error: unknown) => (error instanceof Error ? error.message : String(error));

function answer(collect: (spec: AnalyticsRowsSpec) => unknown, job: AnalyticsRowsJob): void {
  let reply: AnalyticsRowsReply;
  try {
    const db = openReadOnly();
    reply = { id: job.id, ok: true, rows: db.transaction(() => collect(job.spec))() };
  } catch (error) {
    reply = { id: job.id, ok: false, error: message(error) };
  }
  parentPort?.postMessage(reply);
}

// Jobs posted before the listener exists wait in the port, so the client may send its first
// job at once. One job at a time: the handler is synchronous.
async function main(): Promise<void> {
  try {
    openReadOnly();
    const { collectAnalyticsRows } = await import("./analyticsRows");
    parentPort?.on("message", (job: AnalyticsRowsJob) => answer(collectAnalyticsRows, job));
    parentPort?.postMessage({ ready: true } satisfies AnalyticsRowsReady);
  } catch (error) {
    parentPort?.postMessage({ ready: false, error: message(error) } satisfies AnalyticsRowsReady);
  }
}

void main();
