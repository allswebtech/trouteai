import { IMPORT_STRIPPED_SETTINGS_KEYS } from "@/shared/constants/securityImpactingSettings";
import { updateSettingsSchema } from "@/shared/validation/settingsSchemas";

const settingsKeySchema = updateSettingsSchema.partial();

/**
 * Drops the password (and any `currentPassword`), every key PATCH only accepts after password
 * re-auth, and the dashboard session state (`sessionsValidAfter`, `revokedDashboardSessions`).
 */
export function stripSecurityImpactingSettings(settings: object): Record<string, unknown> {
  const safeSettings: Record<string, unknown> = { ...settings };
  for (const key of IMPORT_STRIPPED_SETTINGS_KEYS) {
    delete safeSettings[key];
  }
  return safeSettings;
}

/**
 * Validates each key on its own with the PATCH /api/settings schema. A key that fails is dropped
 * and named, so one bad value cannot poison the stored settings. Keys the schema does not know
 * (written by other routes, such as `tailscaleUrl`) are kept, as before.
 */
export function dropInvalidSettings(settings: Record<string, unknown>) {
  const valid: Record<string, unknown> = {};
  const ignoredKeys: string[] = [];
  for (const [key, value] of Object.entries(settings)) {
    // Old backups store the Codex tier as a bare boolean. PATCH no longer accepts it, but
    // resolveCodexGlobalFastServiceTier still reads it, so keep it.
    if (key === "codexServiceTier" && typeof value === "boolean") {
      valid[key] = value;
      continue;
    }
    const parsed = settingsKeySchema.safeParse({ [key]: value });
    if (!parsed.success) {
      ignoredKeys.push(key);
      continue;
    }
    // Store what PATCH would store (coerced and trimmed). The schema strips keys it does not
    // know, so for those keep the value as sent.
    valid[key] = Object.hasOwn(parsed.data, key) ? parsed.data[key] : value;
  }
  return { valid, ignoredKeys };
}
