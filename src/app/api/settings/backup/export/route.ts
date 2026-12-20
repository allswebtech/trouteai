import { NextResponse } from "next/server";
import {
  CREDENTIAL_EXPORT_FORBIDDEN_MESSAGE,
  requireOperatorCredential,
} from "@/lib/api/operatorCredential";
import { buildSettingsBackup, settingsBackupExportSchema } from "@/lib/backup/settingsBackup";
import { getAuditRequestContext, logAuditEvent } from "@/lib/compliance/index";
import { transferErrorResponse } from "@/lib/transfer/transferRouteErrors";
import { isValidationFailure, validateBody } from "@/shared/validation/helpers";

/**
 * POST /api/settings/backup/export
 * One file with the settings, provider accounts, provider nodes, combos, teams and API keys,
 * made while the gateway runs. The readable part carries no credential; with
 * `includeSecrets: true` the accounts, keys and secret settings are added, sealed under the
 * caller's passphrase. An empty body is a backup without secrets.
 */
export async function POST(request: Request) {
  const verdict = await requireOperatorCredential(request, {
    forbiddenMessage: CREDENTIAL_EXPORT_FORBIDDEN_MESSAGE,
  });
  if (verdict.ok === false) return verdict.response;

  let body: unknown = {};
  const text = await request.text();
  if (text.trim()) {
    try {
      body = JSON.parse(text);
    } catch {
      return NextResponse.json({ error: { message: "Invalid JSON body" } }, { status: 400 });
    }
  }
  const validation = validateBody(settingsBackupExportSchema, body);
  if (isValidationFailure(validation)) {
    return NextResponse.json({ error: validation.error }, { status: 400 });
  }

  try {
    const file = await buildSettingsBackup(validation.data);
    if (validation.data.includeSecrets) {
      const auditContext = getAuditRequestContext(request);
      logAuditEvent({
        action: "provider.credentials.exported",
        actor: "admin",
        target: "settings-backup",
        resourceType: "provider_credentials",
        status: "success",
        ipAddress: auditContext.ipAddress || undefined,
        requestId: auditContext.requestId,
        metadata: { via: "settings-backup", providers: file.providers.length },
      });
    }
    const stamp = new Date().toISOString().replace(/[:.]/g, "-");
    return new NextResponse(JSON.stringify(file, null, 2), {
      status: 200,
      headers: {
        "Content-Type": "application/json",
        "Cache-Control": "no-store",
        "Content-Disposition": `attachment; filename="trouteai-settings-backup-${stamp}.json"`,
      },
    });
  } catch (error) {
    return transferErrorResponse(error, "Failed to make the settings backup");
  }
}
