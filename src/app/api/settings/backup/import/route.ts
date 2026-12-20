import { NextResponse } from "next/server";
import {
  CREDENTIAL_IMPORT_FORBIDDEN_MESSAGE,
  requireOperatorCredential,
} from "@/lib/api/operatorCredential";
import { createErrorResponse } from "@/lib/api/errorResponse";
import {
  applySettingsBackup,
  SettingsBackupSafetyCopyError,
  settingsBackupImportSchema,
} from "@/lib/backup/settingsBackup";
import { getAuditRequestContext, logAuditEvent } from "@/lib/compliance/index";
import { ReservedSystemApiKeyImportError } from "@/lib/db/jsonMigration/apiKeysImport";
import { transferErrorResponse } from "@/lib/transfer/transferRouteErrors";
import { sanitizeErrorMessage } from "@trouteai/open-sse/utils/error";
import { isValidationFailure, validateBody } from "@/shared/validation/helpers";

/**
 * POST /api/settings/backup/import
 * Writes a file from POST /api/settings/backup/export into this install (upsert by id; nothing
 * is deleted; a combo or team whose name exists here under another id updates the local one; a
 * safety copy of the database is always made first, and when it cannot be made nothing is
 * imported). Provider accounts, API keys, key teams and node header values come back only
 * from the sealed part, so they need its passphrase; without it the settings, nodes, teams and
 * combos are restored and the answer says `secrets: "skipped"`. The password, the login switch
 * and every setting that needs password re-auth are never written by an import.
 */
export async function POST(request: Request) {
  const verdict = await requireOperatorCredential(request, {
    forbiddenMessage: CREDENTIAL_IMPORT_FORBIDDEN_MESSAGE,
  });
  if (verdict.ok === false) return verdict.response;

  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return NextResponse.json({ error: { message: "Invalid JSON body" } }, { status: 400 });
  }
  const validation = validateBody(settingsBackupImportSchema, body);
  if (isValidationFailure(validation)) {
    return NextResponse.json({ error: validation.error }, { status: 400 });
  }

  try {
    const result = await applySettingsBackup(validation.data.backup, {
      passphrase: validation.data.passphrase,
    });
    const auditContext = getAuditRequestContext(request);
    logAuditEvent({
      action: "settings.backup.imported",
      actor: "admin",
      target: "settings-backup",
      resourceType: "settings",
      status: "success",
      ipAddress: auditContext.ipAddress || undefined,
      requestId: auditContext.requestId,
      metadata: { secrets: result.secrets, providers: result.providers, apiKeys: result.apiKeys },
    });
    return NextResponse.json({ success: true, ...result });
  } catch (error) {
    if (error instanceof ReservedSystemApiKeyImportError) {
      return NextResponse.json({ error: sanitizeErrorMessage(error.message) }, { status: 400 });
    }
    if (error instanceof SettingsBackupSafetyCopyError) {
      return createErrorResponse({ status: 500, message: error.message, type: "server_error" });
    }
    return transferErrorResponse(error, "Failed to import the settings backup");
  }
}
