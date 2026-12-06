import { NextRequest, NextResponse } from "next/server";
import { getDbInstance, SQLITE_FILE } from "@/lib/db/core";
import { exportAllSummaryRows } from "@/lib/db/backup";
import { CALL_LOGS_DIR } from "@/lib/usage/callLogArtifacts";
import fs from "fs";
import path from "path";
import os from "os";
import { execFileSync } from "node:child_process";
import {
  BackupKeyError,
  PASSPHRASE_HEADER,
  keyLinesFromEnv,
  packKeyBackup,
  passphraseProblem,
  sealWithPassphrase,
} from "@/lib/db/backupSeal";
import { isAuthenticated } from "@/shared/utils/apiAuth";
import { sanitizeErrorMessage } from "@trouteai/open-sse/utils/error";

/**
 * GET /api/db-backups/exportAll
 * Exports the entire database + settings as a ZIP archive
 * With the x-backup-passphrase header: a backup with its key (a sealed .trbk file) instead.
 * Security: Requires admin authentication.
 */
export async function GET(request: NextRequest) {
  if (!(await isAuthenticated(request)))
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });

  try {
    if (!SQLITE_FILE) {
      return NextResponse.json(
        { error: "Export is only available in local (non-cloud) mode" },
        { status: 400 }
      );
    }

    const db = getDbInstance();

    // Backup with its key: the database and the key settings that open its accounts, sealed with
    // a passphrase the owner types (a header, never the address). Same sign-in as the full export.
    const passphrase = request.headers.get(PASSPHRASE_HEADER);
    if (passphrase !== null) {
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
        await db.backup(copy);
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
      } catch (e) {
        if (e instanceof BackupKeyError) {
          return NextResponse.json({ error: e.message }, { status: e.status });
        }
        throw e;
      } finally {
        fs.rmSync(keyDir, { recursive: true, force: true });
      }
    }

    const timestamp = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);
    // A private folder of its own (mode 0700): the temp folder is shared with the other users of
    // the computer, and these names can be guessed (the time to the second), so a file or link
    // planted under them would be written through. Removed as a whole, also on a failure.
    const workDir = fs.mkdtempSync(path.join(os.tmpdir(), "trouteai-export-all-"));
    const tempDir = path.join(workDir, `trouteai-export-${timestamp}`);
    const tarPath = path.join(workDir, `trouteai-full-backup-${timestamp}.tar.gz`);

    try {
      // Create temp directory
      fs.mkdirSync(tempDir, { recursive: true });

      // 1. Export database using native backup API
      const dbBackupPath = path.join(tempDir, "storage.sqlite");
      await db.backup(dbBackupPath);

      // 2–5. Export settings, combos, provider connections, API keys (via db module)
      const { settings, combos, providers, apiKeys, reasoningRoutingRules } =
        exportAllSummaryRows();
      fs.writeFileSync(path.join(tempDir, "settings.json"), JSON.stringify(settings, null, 2));
      fs.writeFileSync(path.join(tempDir, "combos.json"), JSON.stringify(combos, null, 2));
      fs.writeFileSync(path.join(tempDir, "providers.json"), JSON.stringify(providers, null, 2));
      fs.writeFileSync(path.join(tempDir, "api-keys.json"), JSON.stringify(apiKeys, null, 2));
      fs.writeFileSync(
        path.join(tempDir, "reasoning-routing-rules.json"),
        JSON.stringify(reasoningRoutingRules, null, 2)
      );

      // 6. Export call log artifacts directory
      if (CALL_LOGS_DIR && fs.existsSync(CALL_LOGS_DIR)) {
        fs.cpSync(CALL_LOGS_DIR, path.join(tempDir, "call_logs"), { recursive: true });
      }

      // 7. Export metadata
      const metadata = {
        exportedAt: new Date().toISOString(),
        version: process.env.npm_package_version || "unknown",
        format: "trouteai-full-backup-v1",
        contents: [
          "storage.sqlite - Full database",
          "settings.json - Key-value settings",
          "combos.json - Combo configurations",
          "providers.json - Provider connections (no credentials)",
          "api-keys.json - API key metadata (masked)",
          "reasoning-routing-rules.json - Reasoning routing policies",
          "call_logs/ - Detailed call log artifacts",
        ],
      };
      fs.writeFileSync(path.join(tempDir, "metadata.json"), JSON.stringify(metadata, null, 2));

      // Create ZIP using tar (available on all Linux/macOS, and the archiver npm package is not installed)
      // We'll use Node.js built-in zlib to create a simple tar.gz instead
      execFileSync("tar", ["-czf", tarPath, "-C", path.dirname(tempDir), path.basename(tempDir)], {
        timeout: 30000,
      });

      // Read the archive
      const archiveBuffer = fs.readFileSync(tarPath);

      // Cleanup
      fs.rmSync(workDir, { recursive: true, force: true });

      return new NextResponse(archiveBuffer, {
        status: 200,
        headers: {
          "Content-Type": "application/gzip",
          "Content-Disposition": `attachment; filename="trouteai-full-backup-${timestamp}.tar.gz"`,
          "Content-Length": archiveBuffer.length.toString(),
        },
      });
    } catch (innerError) {
      // Cleanup on error
      try {
        fs.rmSync(workDir, { recursive: true, force: true });
      } catch {
        /* ignore cleanup errors */
      }
      throw innerError;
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
