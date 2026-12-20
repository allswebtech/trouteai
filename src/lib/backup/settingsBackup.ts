/**
 * Settings backup: one file with the settings, provider accounts, provider nodes, combos, teams
 * and API keys, made while the gateway runs (no stop, no database copy).
 *
 * The readable part carries no credential: provider accounts and API keys appear as metadata,
 * secret settings and provider node headers as names only. When the caller asks for secrets,
 * they travel in one passphrase-sealed part (scrypt + AES-256-GCM,
 * `src/lib/transfer/sealedPayload.ts`): the full accounts, the full API keys with the team each
 * key bills to, the secret settings and the node header values. Without that part (or its
 * passphrase) an import restores the settings, nodes (without header values), teams and combos;
 * accounts, keys, key teams and header values need the secrets.
 */
import { z } from "zod";

import { filterPaidComboSteps } from "@/app/api/settings/export-json/route";
import { clearBudgetCache } from "@/domain/costRules";
import { SETTINGS_SECRET_KEYS } from "@/lib/api/settingsSecrets";
import { clearApiKeyCaches, getClientApiKeys } from "@/lib/db/apiKeys";
import { backupDbFileAwaited } from "@/lib/db/backup";
import { getCombos } from "@/lib/db/combos";
import { getDbInstance } from "@/lib/db/core";
import { runJsonMigration, type LegacyJsonData } from "@/lib/db/jsonMigration";
import { getProviderConnections } from "@/lib/db/providers";
import { getCachedProviderNodes, invalidateDbCache } from "@/lib/db/readCache";
import { getSettings } from "@/lib/db/settings";
import { listAllApiKeyBillingHistory, listTeams } from "@/lib/db/teams";
import {
  PROVIDER_SPECIFIC_DATA_MASKED_LIST_FIELDS,
  sanitizeProviderSpecificDataForResponse,
} from "@/lib/providers/requestDefaults";
import { dropInvalidSettings, stripSecurityImpactingSettings } from "@/lib/settings/importSanitize";
import { APP_CONFIG } from "@/shared/constants/appConfig";
import { openSealedJson, sealJson } from "@/lib/transfer/sealedPayload";
import {
  MIN_TRANSFER_PASSPHRASE_LENGTH,
  sealedEnvelopeSchema,
} from "@/shared/validation/schemas/providerTransfer";
import { setSystemPromptConfig } from "@trouteai/open-sse/services/systemPrompt.ts";

export const SETTINGS_BACKUP_FORMAT = "trouteai-settings-backup";
export const SETTINGS_BACKUP_VERSION = 1;
/** Authenticated with the sealed part, so it cannot be moved under another file header. */
const SECRETS_ASSOCIATED_DATA = `${SETTINGS_BACKUP_FORMAT}/${SETTINGS_BACKUP_VERSION}/secrets`;
const MAX_ITEMS = 10_000;
const MAX_PASSPHRASE_LENGTH = 1024;

type JsonRecord = Record<string, unknown>;

/** The safety copy before an import could not be made, so the import wrote nothing. */
export class SettingsBackupSafetyCopyError extends Error {
  constructor() {
    super(
      "The safety copy of the database could not be made, so nothing was imported. " +
        "Check the free disk space and the backup folder, then try again."
    );
    this.name = "SettingsBackupSafetyCopyError";
  }
}

/** Never in a backup, not even sealed: the dashboard password and the login switch. */
const NEVER_EXPORTED_SETTINGS = ["password", "requireLogin"] as const;
/** API key fields that are the key itself or derived from it. */
const API_KEY_SECRET_FIELDS = ["key", "keyHash", "keyPrefix"] as const;
/** Provider account fields that are credentials. */
const CONNECTION_SECRET_FIELDS = ["apiKey", "accessToken", "refreshToken", "idToken"] as const;
/** A provider node field with one of these names is held back from the readable part. */
const SECRET_FIELD_NAME = /(api[-_]?key|secret|password|token|cookie|credential)/i;

export const settingsBackupExportSchema = z
  .object({
    includeSecrets: z.boolean().optional().default(false),
    passphrase: z
      .string()
      .min(
        MIN_TRANSFER_PASSPHRASE_LENGTH,
        `Passphrase must be at least ${MIN_TRANSFER_PASSPHRASE_LENGTH} characters`
      )
      .max(MAX_PASSPHRASE_LENGTH)
      .optional(),
  })
  .strict()
  .refine((value) => !value.includeSecrets || typeof value.passphrase === "string", {
    message: "A passphrase is needed to seal the secrets",
    path: ["passphrase"],
  });

const records = z.array(z.record(z.string(), z.unknown())).max(MAX_ITEMS);

export const settingsBackupFileSchema = z.object({
  format: z.literal(SETTINGS_BACKUP_FORMAT),
  version: z.literal(SETTINGS_BACKUP_VERSION),
  exportedAt: z.string().max(64).optional(),
  appVersion: z.string().max(64).optional(),
  summary: z.record(z.string(), z.unknown()).optional(),
  settings: z.record(z.string(), z.unknown()),
  secretSettings: z.array(z.string().max(200)).max(200).optional(),
  providerNodes: records,
  providers: records,
  combos: records,
  teams: records.optional(),
  apiKeys: records,
  secrets: sealedEnvelopeSchema.optional(),
});

export const settingsBackupImportSchema = z
  .object({
    backup: settingsBackupFileSchema,
    passphrase: z.string().min(1).max(MAX_PASSPHRASE_LENGTH).optional(),
  })
  .strict();

export type SettingsBackupFile = z.infer<typeof settingsBackupFileSchema>;

const sealedSecretsSchema = z.object({
  settings: z.record(z.string(), z.unknown()),
  providerConnections: records,
  apiKeys: records,
  /** `{ id, customHeaders }` per provider node that has headers. */
  nodeHeaders: records.optional(),
  /** Which team each key bills to, and since when (api_key_billing_team_history). */
  apiKeyBillingTeamHistory: records.optional(),
});

function isConfigured(value: unknown): boolean {
  if (typeof value === "string") return value.length > 0;
  return value !== null && value !== undefined && value !== false;
}

function withoutFields(record: JsonRecord, fields: readonly string[]): JsonRecord {
  const copy: JsonRecord = { ...record };
  for (const field of fields) delete copy[field];
  return copy;
}

function connectionMetadata(connection: JsonRecord): JsonRecord {
  const metadata = withoutFields(connection, CONNECTION_SECRET_FIELDS);
  for (const field of CONNECTION_SECRET_FIELDS) {
    metadata[`has${field[0].toUpperCase()}${field.slice(1)}`] = isConfigured(connection[field]);
  }
  if (connection.providerSpecificData) {
    const data = sanitizeProviderSpecificDataForResponse(connection.providerSpecificData, {
      revealKeys: false,
    });
    // Masked keys still show a few characters of each key: not in the readable part.
    metadata.providerSpecificData = data
      ? withoutFields(data, PROVIDER_SPECIFIC_DATA_MASKED_LIST_FIELDS)
      : undefined;
  }
  return metadata;
}

function hasHeaders(node: JsonRecord): boolean {
  const headers = node.customHeaders;
  return typeof headers === "object" && headers !== null && Object.keys(headers).length > 0;
}

/** Header values can be gateway tokens under any name: the readable part has the names only. */
function nodeMetadata(node: JsonRecord): JsonRecord {
  const metadata = Object.fromEntries(
    Object.entries(node).filter(([key]) => key !== "customHeaders" && !SECRET_FIELD_NAME.test(key))
  );
  if (hasHeaders(node)) metadata.customHeaderNames = Object.keys(node.customHeaders as JsonRecord);
  return metadata;
}

/**
 * Make the backup file from the live database. Reads only; a running gateway keeps serving.
 * `passphrase` is used only when `includeSecrets` is true.
 */
export async function buildSettingsBackup(options: {
  includeSecrets?: boolean;
  passphrase?: string;
}): Promise<SettingsBackupFile> {
  const rawSettings = (await getSettings()) as JsonRecord;
  const settings = withoutFields(rawSettings, NEVER_EXPORTED_SETTINGS);
  const secretSettings: JsonRecord = {};
  for (const key of SETTINGS_SECRET_KEYS) {
    if (Object.hasOwn(settings, key)) {
      if (isConfigured(settings[key])) secretSettings[key] = settings[key];
      delete settings[key];
    }
  }

  const connections = (await getProviderConnections()) as JsonRecord[];
  const nodes = ((await getCachedProviderNodes()) ?? []).filter(Boolean) as JsonRecord[];
  const combosRaw = (await getCombos()) as JsonRecord[];
  const combos =
    rawSettings.hidePaidModels === true
      ? (filterPaidComboSteps(combosRaw as Array<{ models?: unknown }>) as JsonRecord[])
      : combosRaw;
  const apiKeys = (await getClientApiKeys()) as unknown as JsonRecord[];
  const teams = listTeams({ includeArchived: true }) as unknown as JsonRecord[];

  const file: SettingsBackupFile = {
    format: SETTINGS_BACKUP_FORMAT,
    version: SETTINGS_BACKUP_VERSION,
    exportedAt: new Date().toISOString(),
    appVersion: APP_CONFIG.version,
    summary: {
      providers: connections.length,
      providerNodes: nodes.length,
      combos: combos.length,
      apiKeys: apiKeys.length,
      teams: teams.length,
      secrets: options.includeSecrets === true,
    },
    settings,
    secretSettings: Object.keys(secretSettings),
    providerNodes: nodes.map(nodeMetadata),
    providers: connections.map(connectionMetadata),
    combos: combos.map((combo) => ({ ...combo })),
    teams: teams.map((team) => ({ ...team })),
    apiKeys: apiKeys.map((apiKey) => withoutFields(apiKey, API_KEY_SECRET_FIELDS)),
  };

  if (options.includeSecrets) {
    if (!options.passphrase) throw new Error("A passphrase is needed to seal the secrets");
    // Through JSON once: the account rows are lazy proxies, the sealed copy must be plain data.
    const secrets = JSON.parse(
      JSON.stringify({
        settings: secretSettings,
        providerConnections: connections,
        apiKeys,
        nodeHeaders: nodes
          .filter(hasHeaders)
          .map((node) => ({ id: node.id, customHeaders: node.customHeaders })),
        apiKeyBillingTeamHistory: listAllApiKeyBillingHistory(),
      })
    );
    file.secrets = await sealJson(secrets, options.passphrase, SECRETS_ASSOCIATED_DATA);
  }
  return file;
}

export interface SettingsBackupImportResult {
  settings: number;
  ignoredSettings: string[];
  providerNodes: number;
  combos: number;
  teams: number;
  providers: number;
  apiKeys: number;
  /** "restored", "skipped" (sealed part present, no passphrase) or "none" (file has none). */
  secrets: "restored" | "skipped" | "none";
}

/**
 * Write a backup file into the live database (upsert by id; nothing is deleted; a combo or team
 * whose name exists here under another id updates the local one). Opens the
 * sealed part when a passphrase is given and throws SealedPayloadError when it is wrong.
 * A safety copy of the database is always made before the first write, also with automatic
 * backups off; when it cannot be made, it throws SettingsBackupSafetyCopyError and writes nothing.
 */
export async function applySettingsBackup(
  file: SettingsBackupFile,
  options: { passphrase?: string } = {}
): Promise<SettingsBackupImportResult> {
  let secrets: z.infer<typeof sealedSecretsSchema> | null = null;
  let secretsState: SettingsBackupImportResult["secrets"] = file.secrets ? "skipped" : "none";
  if (file.secrets && options.passphrase) {
    const opened = await openSealedJson(file.secrets, options.passphrase, SECRETS_ASSOCIATED_DATA);
    secrets = sealedSecretsSchema.parse(opened);
    secretsState = "restored";
  }

  const checked = dropInvalidSettings(
    stripSecurityImpactingSettings({ ...file.settings, ...(secrets?.settings ?? {}) })
  );
  // Header values come only from the sealed part; without it a node keeps the headers it has.
  const headersById = new Map(
    (secrets?.nodeHeaders ?? []).map((entry) => [entry.id, entry.customHeaders])
  );
  const providerNodes = file.providerNodes.map((node) => {
    const rest = withoutFields(node, ["customHeaderNames", "customHeaders"]);
    return headersById.has(node.id) ? { ...rest, customHeaders: headersById.get(node.id) } : rest;
  });
  // A key's team link is written only with the keys and teams it points at (foreign keys).
  const importedKeyIds = new Set((secrets?.apiKeys ?? []).map((apiKey) => apiKey.id));
  const fileTeamIds = new Set((file.teams ?? []).map((team) => team.id));
  const apiKeyBillingTeamHistory = (secrets?.apiKeyBillingTeamHistory ?? []).filter(
    (binding) => importedKeyIds.has(binding.apiKeyId) && fileTeamIds.has(binding.teamId)
  );
  const data: LegacyJsonData = {
    settings: checked.valid,
    providerNodes,
    combos: file.combos,
    ...(file.teams ? { teams: file.teams } : {}),
    ...(secrets
      ? {
          providerConnections: secrets.providerConnections,
          apiKeys: secrets.apiKeys,
          apiKeyBillingTeamHistory,
        }
      : {}),
  } as LegacyJsonData;

  // Mandatory (the routine backup switches and the hourly throttle do not apply) and awaited, so
  // the copy is complete before the first write and a failed copy stops the import.
  try {
    await backupDbFileAwaited("pre-settings-backup-import", { mandatory: true });
  } catch (error) {
    console.error(
      "[DB] Safety copy before the settings import failed:",
      error instanceof Error ? error.message : String(error)
    );
    throw new SettingsBackupSafetyCopyError();
  }
  const db = getDbInstance();
  const counts = runJsonMigration(db, data);
  clearApiKeyCaches();
  invalidateDbCache();
  clearBudgetCache();
  const imported = await getSettings();
  if (imported.systemPrompt) setSystemPromptConfig(imported.systemPrompt);

  return {
    settings: Object.keys(checked.valid).length,
    ignoredSettings: checked.ignoredKeys,
    providerNodes: counts.nodes,
    combos: counts.combos,
    teams: file.teams?.length ?? 0,
    providers: counts.connections,
    apiKeys: counts.apiKeys,
    secrets: secretsState,
  };
}
