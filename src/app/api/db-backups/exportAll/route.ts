import { NextRequest, NextResponse } from "next/server";
import { getDbInstance, SQLITE_FILE } from "@/lib/db/core";
import { exportAllSummaryRows, scrubSystemApiKeySecretsInCopy } from "@/lib/db/backup";
import { getCallLogsDir } from "@/lib/usage/callLogArtifacts";
import fs from "fs";
import { createReadStream } from "node:fs";
import { Readable } from "node:stream";
import path from "path";
import os from "os";
import { execFile } from "node:child_process";
import {
  CREDENTIAL_EXPORT_FORBIDDEN_MESSAGE,
  requireOperatorCredential,
} from "@/lib/api/operatorCredential";
import {
  BackupKeyError,
  PASSPHRASE_HEADER,
  keyLinesFromEnv,
  packKeyBackup,
  passphraseProblem,
  sealWithPassphrase,
} from "@/lib/db/backupSeal";
import { sanitizeErrorMessage } from "@trouteai/open-sse/utils/error";

/**
 * Run `tar` without blocking the event loop. `execFile` is looked up through the
 * property access at call time (not captured once) so tests can substitute it.
 */
function runTar(args: string[], options: { cwd: string; timeout: number }): Promise<void> {
  const { promise, resolve, reject } = Promise.withResolvers<void>();
  execFile("tar", args, options, (error) => {
    if (error) reject(error);
    else resolve();
  });
  return promise;
}

/**
 * GET /api/db-backups/exportAll
 * Exports the database and settings as a tar.gz archive, with system API key
 * secrets and prefixes removed. All other stored credentials remain in the SQLite file.
 * With the x-backup-passphrase header: a backup with its key (a sealed .trbk file) instead.
 * Security: operator-only (dashboard session, local CLI, or login disabled); API keys
 * and `oma_` access tokens get 403.
 */
export async function GET(request: NextRequest) {
  const operatorVerdict = await requireOperatorCredential(request, {
    forbiddenMessage: CREDENTIAL_EXPORT_FORBIDDEN_MESSAGE,
  });
  if (operatorVerdict.ok === false) return operatorVerdict.response;

  const passphrase = request.headers.get(PASSPHRASE_HEADER);
  if (passphrase !== null) return buildKeyBackupResponse(passphrase);
  return buildFullExportResponse(request);
}

/**
 * Backup with its key: the database and the key settings that open its accounts, sealed with a
 * passphrase the owner types (a header, never the address). Same sign-in as the full export.
 */
async function buildKeyBackupResponse(passphrase: string): Promise<Response> {
  try {
    if (!SQLITE_FILE) {
      return NextResponse.json(
        { error: "Export is only available in local (non-cloud) mode" },
        { status: 400 }
      );
    }
    const problem = passphraseProblem(passphrase);
    if (problem) return NextResponse.json({ error: problem }, { status: 400 });
    if (!process.env.STORAGE_ENCRYPTION_KEY?.trim()) {
      return NextResponse.json(
        {
          error:
            "This gateway has no storage key, so its accounts are not encrypted. Use Export database instead.",
        },
        { status: 409 }
      );
    }
    const keyDir = fs.mkdtempSync(path.join(os.tmpdir(), "trouteai-key-backup-"));
    try {
      const copy = path.join(keyDir, "storage.sqlite");
      await getDbInstance().backup(copy);
      await scrubSystemApiKeySecretsInCopy(copy);
      const sealed = await sealWithPassphrase(
        packKeyBackup(fs.readFileSync(copy), keyLinesFromEnv()),
        passphrase
      );
      const stamp = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);
      return new NextResponse(new Uint8Array(sealed), {
        status: 200,
        headers: {
          "Content-Type": "application/octet-stream",
          "Content-Disposition": `attachment; filename="trouteai-backup-with-key-${stamp}.trbk"`,
          "Content-Length": sealed.length.toString(),
          "Cache-Control": "no-store",
        },
      });
    } finally {
      fs.rmSync(keyDir, { recursive: true, force: true });
    }
  } catch (error: unknown) {
    if (error instanceof BackupKeyError) {
      return NextResponse.json({ error: error.message }, { status: error.status });
    }
    console.error("[ExportAll] Error:", error);
    return NextResponse.json(
      {
        error: "Failed to create the backup with its key",
        details: sanitizeErrorMessage(error instanceof Error ? error.message : String(error)),
      },
      { status: 500 }
    );
  }
}

const ARCHIVE_CONTENTS = [
  "storage.sqlite - Database with system API key secrets and prefixes removed",
  "settings.json - Key-value settings",
  "combos.json - Combo configurations",
  "providers.json - Provider connections (no credentials)",
  "api-keys.json - API key metadata (masked, with blank system key prefixes)",
  "reasoning-routing-rules.json - Reasoning routing policies",
  "call_logs/ - Detailed call log artifacts",
  "metadata.json - Archive format and contents",
];

/** Stage the JSON sidecars and call-log artifacts. */
function writeExportSidecars(payloadDir: string): void {
  const { settings, combos, providers, apiKeys, reasoningRoutingRules } = exportAllSummaryRows();
  const write = (name: string, value: unknown) =>
    fs.writeFileSync(path.join(payloadDir, name), JSON.stringify(value, null, 2));

  write("settings.json", settings);
  write("combos.json", combos);
  write("providers.json", providers);
  write("api-keys.json", apiKeys);
  write("reasoning-routing-rules.json", reasoningRoutingRules);

  const callLogsDir = getCallLogsDir();
  if (callLogsDir && fs.existsSync(callLogsDir)) {
    fs.cpSync(callLogsDir, path.join(payloadDir, "call_logs"), { recursive: true });
  }

  write("metadata.json", {
    exportedAt: new Date().toISOString(),
    version: process.env.npm_package_version || "unknown",
    format: "trouteai-full-backup-v1",
    contents: ARCHIVE_CONTENTS,
  });
}

/**
 * Stream the finished archive and remove the work directory once the response
 * has consumed it (or the client aborts).
 *
 * `Readable.toWeb` pulls from the file only as the client drains the response,
 * so a slow client applies backpressure instead of buffering the archive in
 * the queue. The `close` event covers normal end, errors and destruction; an
 * abort only destroys the stream and lets `close` do the cleanup.
 */
function streamArchive(
  tarPath: string,
  workDir: string,
  request: NextRequest,
  headers: Record<string, string>
): Response {
  const archiveStream = createReadStream(tarPath);
  // `close` fires only after the descriptor is released, so the directory is
  // removed from here alone: Windows can refuse to remove a file still open.
  archiveStream.once("close", () => {
    try {
      fs.rmSync(workDir, { recursive: true, force: true });
    } catch {
      // Cleanup must not replace a successful response.
    }
  });

  // A client that left during the backup or tar has already fired `abort`, and
  // Next drops such a response without reading or cancelling its body.
  const abort = () => archiveStream.destroy();
  if (request.signal.aborted) abort();
  else request.signal.addEventListener("abort", abort, { once: true });

  return new Response(Readable.toWeb(archiveStream) as ReadableStream<Uint8Array>, {
    status: 200,
    headers,
  });
}

async function buildFullExportResponse(request: NextRequest): Promise<Response> {
  try {
    if (!SQLITE_FILE) {
      return NextResponse.json(
        { error: "Export is only available in local (non-cloud) mode" },
        { status: 400 }
      );
    }

    const db = getDbInstance();
    const timestamp = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);
    // Use mkdtempSync (exclusive creation, random suffix) instead of a
    // deterministic timestamp path — a predictable path lets a local
    // attacker pre-place a symlink and redirect the write (TOCTOU).
    const workDir = fs.mkdtempSync(path.join(os.tmpdir(), "trouteai-export-"));
    const payloadDir = path.join(workDir, path.basename(workDir));
    const archiveName = `trouteai-full-backup-${timestamp}.tar.gz`;
    const tarPath = path.join(workDir, archiveName);

    try {
      fs.mkdirSync(payloadDir);
      const sqlitePath = path.join(payloadDir, "storage.sqlite");
      await db.backup(sqlitePath);
      await scrubSystemApiKeySecretsInCopy(sqlitePath);

      writeExportSidecars(payloadDir);

      // A bare filename avoids GNU tar interpreting a Windows drive colon as a
      // remote archive. The exclusive work directory also isolates concurrent exports.
      // Async exec: execFileSync blocked the shared event loop for the whole
      // tar run (up to the 30s timeout), freezing the LLM proxy and the UI.
      await runTar(["-czf", archiveName, path.basename(payloadDir)], {
        cwd: workDir,
        timeout: 30000,
      });

      // Size for Content-Length without buffering the archive in the heap.
      const { size: archiveSize } = await fs.promises.stat(tarPath);
      return streamArchive(tarPath, workDir, request, {
        "Content-Type": "application/gzip",
        "Content-Disposition": `attachment; filename="${archiveName}"`,
        "Content-Length": String(archiveSize),
      });
    } catch (error) {
      // Nothing is streaming on the failure path: drop the work directory now.
      try {
        fs.rmSync(workDir, { recursive: true, force: true });
      } catch {
        // Cleanup must not replace the original export error.
      }
      throw error;
    }
  } catch (error: unknown) {
    console.error("[ExportAll] Error:", error);
    return NextResponse.json(
      {
        error: "Failed to create full export",
        details: sanitizeErrorMessage(error instanceof Error ? error.message : String(error)),
      },
      { status: 500 }
    );
  }
}
