#!/usr/bin/env node
import { createRequire } from "node:module";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = fileURLToPath(new URL("../../", import.meta.url));

/**
 * Dev start: check that better-sqlite3 opens a database under this Node. Version 13 is a
 * Node-API addon (one build for every Node version), so a Node switch no longer needs a
 * rebuild; what is left to report is a missing or broken install. The server then uses Node's
 * built-in SQLite instead, so this only warns.
 */
export function ensureNativeSqlite({ root = ROOT, logger = console } = {}) {
  try {
    const requireFromRoot = createRequire(resolve(root, "package.json"));
    const Database = requireFromRoot("better-sqlite3");
    const database = new Database(":memory:");
    database.close();
    return { ok: true };
  } catch (error) {
    logger.warn(
      `[dev] better-sqlite3 could not open an in-memory database under Node ${process.version}: ` +
        `${error?.message || error}\n` +
        "      TRouteAI uses Node's built-in SQLite instead. To repair the native driver in a\n" +
        "      checkout, run npm ci, or npm rebuild better-sqlite3 when your platform needs a source build."
    );
    return { ok: false, error };
  }
}
