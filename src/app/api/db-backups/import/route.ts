import { NextResponse } from "next/server";
import path from "path";
import fs from "fs";
import os from "os";
import { swapDbFileForRestore, SQLITE_FILE } from "@/lib/db/core";
import { openDatabaseAsync } from "@/lib/db/adapters/driverFactory";
import type { SqliteAdapter } from "@/lib/db/adapters/types";
import {
  backupDbFileAwaited,
  getTableNamesFromAdapter,
  countImportedRows,
  makeKeyedPreImportCopy,
  summarizeImportCandidate,
  unlinkFileWithRetry,
} from "@/lib/db/backup";
import { DATA_DIR } from "@/lib/db/core";
import { ownLegacyKey } from "@/lib/db/encryption";
import {
  BackupKeyError,
  PASSPHRASE_HEADER,
  SEALED_EXTENSION,
  countUnreadableAccounts,
  isSealedName,
  keySourceRefusal,
  keysSetOutsideServerEnv,
  openWithPassphrase,
  putKeysInForce,
  unpackKeyBackup,
} from "@/lib/db/backupSeal";
import {
  CREDENTIAL_IMPORT_FORBIDDEN_MESSAGE,
  requireOperatorCredential,
} from "@/lib/api/operatorCredential";
import { getSettings } from "@/lib/db/settings";
import { setSystemPromptConfig } from "@trouteai/open-sse/services/systemPrompt.ts";
import { sanitizeErrorMessage } from "@trouteai/open-sse/utils/error";
import {
  readRequestBodyWithLimit,
  RequestBodyTooLargeError,
} from "@/shared/middleware/bodySizeGuard";

const DEFAULT_MAX_UPLOAD_MB = 100;
// Hard ceiling so a misconfigured/hostile value can't ask the route to buffer an
// unbounded file into memory.
const MAX_UPLOAD_MB_CEILING = 4096;

/**
 * Resolve the maximum accepted backup size (bytes) from the environment.
 *
 * Real databases bloat well past the historical 100 MB cap (a 156 MB file that
 * VACUUMs down to 5 MB still can't be re-imported), so the limit is now operator-tunable
 * via `TROUTEAI_DB_IMPORT_MAX_MB`. Invalid / out-of-range values fall back to the 100 MB
 * default and are clamped to a 4 GB ceiling.
 */
export function resolveMaxUploadSizeBytes(env: NodeJS.ProcessEnv = process.env): number {
  const raw = env.TROUTEAI_DB_IMPORT_MAX_MB;
  const parsed = raw === undefined ? NaN : Number(raw);
  const mb =
    Number.isFinite(parsed) && parsed >= 1
      ? Math.min(Math.floor(parsed), MAX_UPLOAD_MB_CEILING)
      : DEFAULT_MAX_UPLOAD_MB;
  return mb * 1024 * 1024;
}

// Required tables that must exist in a valid TRouteAI database
const REQUIRED_TABLES = ["provider_connections", "provider_nodes", "combos", "api_keys"];

const DRY_RUN_TRUE = /^(1|true|yes)$/i;

/** `dryRun` is read from the query string or, for multipart uploads, a form field. */
export function isDryRunValue(value: unknown): boolean {
  return typeof value === "string" && DRY_RUN_TRUE.test(value.trim());
}

function badRequest(error: string): Response {
  return NextResponse.json({ error }, { status: 400 });
}

type Upload = { fileBuffer: Buffer; fileName: string; dryRun: boolean };

export async function readUpload(request: Request): Promise<Upload | Response> {
  const url = new URL(request.url);
  const queryDryRun = isDryRunValue(url.searchParams.get("dryRun"));
  const contentType = request.headers.get("content-type") || "";

  if (contentType.includes("multipart/form-data")) {
    const formData = await request.formData();
    const file = formData.get("file") as File | null;
    if (!file) return badRequest("No file provided. Upload a .sqlite file.");
    return {
      fileBuffer: Buffer.from(await file.arrayBuffer()),
      fileName: file.name,
      dryRun: queryDryRun || isDryRunValue(formData.get("dryRun")),
    };
  }

  // Direct binary transfer to bypass Reverse Proxy / Next.js FormData parsing errors under chunked encoding (Bug)
  // Counted while streaming: a body without Content-Length skips the pipeline's
  // header check entirely, so this branch still needs a real ceiling.
  let buffer: Uint8Array;
  try {
    buffer = await readRequestBodyWithLimit(request, resolveMaxUploadSizeBytes());
  } catch (error) {
    if (error instanceof RequestBodyTooLargeError) {
      return tooLargeResponse();
    }
    throw error;
  }
  if (buffer.byteLength === 0) return badRequest("No file content provided.");
  return {
    fileBuffer: Buffer.from(buffer),
    fileName: url.searchParams.get("filename") || "import.sqlite",
    dryRun: queryDryRun,
  };
}

function tooLargeResponse(): Response {
  const maxUploadSize = resolveMaxUploadSizeBytes();
  return NextResponse.json(
    {
      error:
        `File too large. Maximum allowed size is ${maxUploadSize / (1024 * 1024)} MB. ` +
        `Set TROUTEAI_DB_IMPORT_MAX_MB to raise it, or VACUUM the database before exporting.`,
    },
    { status: 413 }
  );
}

function validateUploadShape(fileName: string, fileSize: number): Response | null {
  if (!fileName.endsWith(".sqlite") && !isSealedName(fileName)) {
    return badRequest("Invalid file type. Only .sqlite and .trbk files are accepted.");
  }
  const maxUploadSize = resolveMaxUploadSizeBytes();
  if (fileSize > maxUploadSize) {
    return tooLargeResponse();
  }
  return null;
}

type OpenedUpload = { fileBuffer: Buffer; fileName: string; keys: Record<string, string> | null };

/**
 * A backup with its key (.trbk) is opened in memory with the x-backup-passphrase header; a wrong
 * passphrase or a changed file stops here, before anything is written. A plain .sqlite passes as
 * it is, with no keys.
 */
async function openUpload(
  request: Request,
  fileBuffer: Buffer,
  fileName: string
): Promise<OpenedUpload | Response> {
  if (!isSealedName(fileName)) return { fileBuffer, fileName, keys: null };
  try {
    const passphrase = request.headers.get(PASSPHRASE_HEADER) ?? "";
    const unpacked = unpackKeyBackup(await openWithPassphrase(fileBuffer, passphrase));
    // The key goes into server.env. Where .env or the environment sets it, that wins at the
    // next start and the imported accounts could not be opened then: refuse now.
    const outside = keysSetOutsideServerEnv(DATA_DIR, Object.keys(unpacked.keys));
    if (outside.length > 0) {
      return NextResponse.json({ error: keySourceRefusal(outside) }, { status: 409 });
    }
    return {
      fileBuffer: Buffer.from(unpacked.sqlite),
      fileName: fileName.slice(0, -SEALED_EXTENSION.length) + ".sqlite",
      keys: unpacked.keys,
    };
  } catch (e) {
    if (e instanceof BackupKeyError) {
      return NextResponse.json({ error: e.message }, { status: e.status });
    }
    throw e;
  }
}

/**
 * The accounts must open with the key this gateway will have (its own, or the one the backup
 * with its key brings). Rows nobody can open are not a backup: nothing is replaced then.
 * A plain database may still hold values under this gateway's legacy key, which the startup
 * migration re-seals. A backup with its key was made after that migration: its key only.
 */
function unreadableAccountsRefusal(
  testDb: SqliteAdapter,
  sealedKeys: Record<string, string> | null
): Response | null {
  const secret = sealedKeys?.STORAGE_ENCRYPTION_KEY ?? process.env.STORAGE_ENCRYPTION_KEY;
  const legacy = sealedKeys ? null : ownLegacyKey();
  const { total, unreadable } = countUnreadableAccounts(testDb, secret, legacy ? [legacy] : []);
  if (unreadable === 0) return null;
  return NextResponse.json(
    {
      error:
        `${unreadable} of ${total} accounts in this file cannot be opened with this gateway's key ` +
        `(they were saved under another key), so nothing was imported. ` +
        `Make a backup with its key on the other gateway and import that, or add the accounts again.`,
      unreadableAccounts: unreadable,
      accounts: total,
    },
    { status: 400 }
  );
}

type CandidateSummary = ReturnType<typeof summarizeImportCandidate>;

/**
 * Open the uploaded file read-only and validate it: SQLite integrity and the required
 * TRouteAI tables. Returns what a real import would load, or the 400 to send.
 *
 * Uses the resilient driver factory (better-sqlite3 → node:sqlite → sql.js) rather than a
 * direct `better-sqlite3` import: in the packaged Electron app that native module is absent
 * from the standalone server's node_modules.
 */
async function inspectCandidate(
  tmpPath: string,
  sealedKeys: Record<string, string> | null
): Promise<CandidateSummary | Response> {
  let testDb: SqliteAdapter | null = null;
  try {
    testDb = await openDatabaseAsync(tmpPath, { readonly: true });
    const result = testDb.pragma("integrity_check") as Array<{ integrity_check?: string }>;
    if (result[0]?.integrity_check !== "ok") {
      return badRequest("Database integrity check failed. The file may be corrupted.");
    }

    const tables = getTableNamesFromAdapter(testDb);
    const missingTables = REQUIRED_TABLES.filter((t) => !tables.includes(t));
    if (missingTables.length > 0) {
      return badRequest(`Invalid TRouteAI database. Missing tables: ${missingTables.join(", ")}`);
    }
    return unreadableAccountsRefusal(testDb, sealedKeys) ?? summarizeImportCandidate(testDb, tables);
  } catch (e) {
    return badRequest(`Invalid database file: ${sanitizeErrorMessage(e)}`);
  } finally {
    if (testDb) testDb.close();
  }
}

/** Swap the validated upload in for the live database and report what is now loaded. */
async function replaceLiveDatabase(
  tmpPath: string,
  fileName: string,
  sealedKeys: Record<string, string> | null
): Promise<Response> {
  // Take the pre-import snapshot and wait for it to finish. It is mandatory (routine
  // backup switches and the hourly throttle do not apply), and a failure aborts the
  // import before any live data is touched. A backup with its key replaces this gateway's
  // key, so its copy has the key that opens it written beside it.
  let previousKeyKept: string | null = null;
  if (sealedKeys) previousKeyKept = await makeKeyedPreImportCopy();
  else await backupDbFileAwaited("pre-import", { mandatory: true });

  await swapDbFileForRestore(async () => {
    const sqliteFilesToReplace = [
      SQLITE_FILE,
      `${SQLITE_FILE}-wal`,
      `${SQLITE_FILE}-shm`,
      `${SQLITE_FILE}-journal`,
    ];
    // The OS may still hold a closed SQLite file handle on Windows.
    for (const filePath of sqliteFilesToReplace) {
      if (!filePath) continue;
      await unlinkFileWithRetry(filePath);
    }
    fs.copyFileSync(tmpPath, SQLITE_FILE!);
    // The key that opens the imported accounts: kept in server.env (mode 600) for the next
    // start, and used by this process from now on.
    if (sealedKeys) putKeysInForce(DATA_DIR, sealedKeys);
  });
  const { connCount, nodeCount, comboCount, keyCount } = countImportedRows();

  console.log(
    `[DB] Imported database from upload: ${connCount} connections, ${nodeCount} nodes, ${comboCount} combos, ${keyCount} API keys`
  );

  // The DB was replaced wholesale — re-hydrate the in-memory Global System Prompt so it
  // reflects the imported settings without requiring a restart.
  try {
    const importedSettings = await getSettings();
    if (importedSettings.systemPrompt) {
      setSystemPromptConfig(importedSettings.systemPrompt);
    }
  } catch {
    // non-fatal: import succeeded; system prompt will hydrate on next restart
  }

  return NextResponse.json({
    imported: true,
    ...(sealedKeys ? { keyImported: true } : {}),
    ...(previousKeyKept
      ? {
          previousKeyKept,
          note:
            `This gateway's previous key is kept beside the backup ${previousKeyKept}, ` +
            `so restoring that backup brings back its accounts.`,
        }
      : {}),
    filename: fileName,
    connectionCount: connCount,
    nodeCount,
    comboCount,
    apiKeyCount: keyCount,
  });
}

/**
 * POST /api/db-backups/import — Upload a .sqlite file to replace the current database.
 *
 * Accepts multipart/form-data with a single "file" field containing the .sqlite backup,
 * or the raw file bytes (`?filename=` names it). A .trbk file (a backup with its key) is
 * opened with the x-backup-passphrase header first. Accounts that cannot be opened with the
 * gateway's key are refused, never imported. Validates integrity, schema, and required
 * tables before replacing the active database.
 *
 * `dryRun=true` (query string, or a multipart `dryRun` field) runs the same validation and
 * returns what WOULD be imported, without the pre-import backup or touching the live
 * database.
 *
 * 🔒 Operator-only: dashboard session, the machine-bound local CLI credential (so
 *    `trouteai sync import` on the server host needs no API key), or login disabled. API
 *    keys of any scope and `oma_` access tokens get 403 — same boundary as the exports: a
 *    machine credential must not be able to replace the database. The dry run goes through
 *    the same guard.
 */
export async function POST(request: Request) {
  const operatorVerdict = await requireOperatorCredential(request, {
    forbiddenMessage: CREDENTIAL_IMPORT_FORBIDDEN_MESSAGE,
  });
  if (operatorVerdict.ok === false) return operatorVerdict.response;
  let tmpDir: string | null = null;

  try {
    const upload = await readUpload(request);
    if (upload instanceof Response) return upload;
    const { dryRun } = upload;

    const shapeError = validateUploadShape(upload.fileName, upload.fileBuffer.length);
    if (shapeError) return shapeError;

    const opened = await openUpload(request, upload.fileBuffer, upload.fileName);
    if (opened instanceof Response) return opened;
    const { fileBuffer, fileName, keys: sealedKeys } = opened;
    if (fileBuffer.length < 4096) return badRequest("File too small to be a valid SQLite database.");

    // Stage the upload in a fresh private directory (mkdtemp: random name, mode 0700),
    // like the export routes. A fixed name under the shared tmpdir could be guessed and
    // pre-created or symlinked by another local user; "wx" refuses to reuse or follow
    // anything already at the final path component, and 0600 keeps the copied
    // credentials private.
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "trouteai-import-"));
    const tmpPath = path.join(tmpDir, "import.sqlite");
    fs.writeFileSync(tmpPath, fileBuffer, { mode: 0o600, flag: "wx" });

    const summary = await inspectCandidate(tmpPath, sealedKeys);
    if (summary instanceof Response) return summary;

    if (dryRun) {
      return NextResponse.json({
        dryRun: true,
        valid: true,
        imported: false,
        filename: fileName,
        sizeBytes: fileBuffer.length,
        connectionCount: summary.connCount,
        nodeCount: summary.nodeCount,
        comboCount: summary.comboCount,
        apiKeyCount: summary.keyCount,
        schemaVersion: summary.schemaVersion,
      });
    }

    return await replaceLiveDatabase(tmpPath, fileName, sealedKeys);
  } catch (error) {
    console.error("[API] Error importing database:", error);
    return NextResponse.json({ error: sanitizeErrorMessage(error) }, { status: 500 });
  } finally {
    // Remove the staging directory and everything in it.
    if (tmpDir) {
      try {
        fs.rmSync(tmpDir, { recursive: true, force: true });
      } catch {
        /* best effort */
      }
    }
  }
}
