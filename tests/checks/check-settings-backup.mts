// The settings backup (src/lib/backup/settingsBackup.ts, POST /api/settings/backup/export and
// /import): one file made while the gateway runs, no credential in its readable part, secrets
// only when asked and then sealed, and an import that brings everything back.
//   DATA_DIR=$(mktemp -d) npx tsx --tsconfig tsconfig.json tests/checks/check-settings-backup.mts
import { randomBytes } from "node:crypto";
import fs from "node:fs";
import path from "node:path";

process.on("warning", () => {});
process.env.STORAGE_ENCRYPTION_KEY ||= randomBytes(32).toString("hex");
process.env.API_KEY_SECRET ||= "fake-check-secret-" + "0".repeat(16);
// Routine backups off: the safety copy before an import must not depend on them.
process.env.DISABLE_SQLITE_AUTO_BACKUP = "true";
for (const k of ["log", "info", "debug"] as const) console[k] = () => {};
const say = (line: string) => process.stdout.write(line + "\n");

let failed = 0;
const check = (name: string, ok: boolean, detail = "") => {
  if (!ok) failed++;
  say(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`);
};

const { getDbInstance, DB_BACKUPS_DIR } = await import("../../src/lib/db/core.ts");
const { tryOpenSync } = await import("../../src/lib/db/adapters/driverFactory.ts");
const { createProviderConnection, getProviderConnections } =
  await import("../../src/lib/db/providers.ts");
const { createCombo, getCombos, deleteCombo } = await import("../../src/lib/db/combos.ts");
const { createApiKey, deleteApiKey, getClientApiKeys } =
  await import("../../src/lib/db/apiKeys.ts");
const { getSettings, updateSettings } = await import("../../src/lib/db/settings.ts");
const { invalidateDbCache } = await import("../../src/lib/db/readCache.ts");
const backup = await import("../../src/lib/backup/settingsBackup.ts");
const { SealedPayloadError, openSealedJson, sealJson } =
  await import("../../src/lib/transfer/sealedPayload.ts");
const { createProviderNode } = await import("../../src/lib/db/providers/nodes.ts");
const { createModelComboMapping } = await import("../../src/lib/db/modelComboMappings.ts");
const { createTeam, assignApiKeyBillingTeam, getActiveBillingTeamForApiKey } =
  await import("../../src/lib/db/teams.ts");

// Values in the shape of credentials, written as joined parts.
const API_KEY = "sk-" + "backupcheck" + "A1B2C3D4E5F6";
const EXTRA_KEY = "sk-" + "backupextra" + "Z9Y8X7W6V5";
const ACCESS = "fake-access-" + "token-" + "Q1W2E3R4";
const REFRESH = "fake-refresh-" + "token-" + "T5Y6U7I8";
const QDRANT = "qdrant-" + "secret-" + "P0O9I8";
const GATEWAY_TOKEN = "Bearer " + "fake-gateway-" + "token-" + "M3N4B5V6";
const PASSPHRASE = "a long backup passphrase";

const openai = (await createProviderConnection({
  provider: "openai",
  authType: "apikey",
  name: "backup-openai",
  apiKey: API_KEY,
  providerSpecificData: { extraApiKeys: [EXTRA_KEY] },
  isActive: true,
})) as { id: string };
const kiro = (await createProviderConnection({
  provider: "kiro",
  authType: "oauth",
  name: "backup-kiro",
  accessToken: ACCESS,
  refreshToken: REFRESH,
  expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
  providerSpecificData: { authMethod: "idc", region: "us-east-1" },
  isActive: true,
})) as { id: string };
const combo = (await createCombo({
  name: "backup-combo",
  strategy: "priority",
  models: [{ id: "s1", kind: "model", model: "openai/gpt-4o-mini", providerId: "openai" }],
} as never)) as { id: string };
const apiKey = (await createApiKey("backup-client", "fake-machine-0001")) as {
  id: string;
  key: string;
};
await updateSettings({ qdrantApiKey: QDRANT, stickyRoundRobinLimit: 7 } as never);
// A node behind an authenticated gateway: its token is a header under a name of its own.
const node = (await createProviderNode({
  type: "openai-compatible",
  name: "backup-node",
  prefix: "bnode",
  apiType: "chat",
  baseUrl: "https://gateway.example.invalid/v1",
  chatPath: "/api/chat",
  modelsPath: "/api/models",
  customHeaders: { "cf-aig-authorization": GATEWAY_TOKEN, "X-Org": "backup-org" },
})) as { id: string };
// Rows that hang on the combo and on the team: an import must not delete them.
await createModelComboMapping({ pattern: "gpt-*", comboId: combo.id });
const team = createTeam({ name: "backup-team" });
assignApiKeyBillingTeam(apiKey.id, team.id);

const secretsIn = (text: string) =>
  [API_KEY, EXTRA_KEY, ACCESS, REFRESH, QDRANT, GATEWAY_TOKEN, apiKey.key].filter((v) =>
    text.includes(v)
  );
const db = getDbInstance();
const nodeRow = () =>
  db
    .prepare("SELECT chat_path, models_path, custom_headers_json FROM provider_nodes WHERE id = ?")
    .get(node.id) as
    | { chat_path: string | null; models_path: string | null; custom_headers_json: string | null }
    | undefined;
const nodeHeaders = () => JSON.parse(nodeRow()?.custom_headers_json || "null");
const nodePathsBack = () =>
  nodeRow()?.chat_path === "/api/chat" && nodeRow()?.models_path === "/api/models";
const nodeWhole = () =>
  nodePathsBack() &&
  nodeHeaders()?.["cf-aig-authorization"] === GATEWAY_TOKEN &&
  nodeHeaders()?.["X-Org"] === "backup-org";
const mappings = () =>
  (
    db
      .prepare("SELECT count(*) AS n FROM model_combo_mappings WHERE combo_id = ?")
      .get(combo.id) as {
      n: number;
    }
  ).n;
const keyTeam = () => getActiveBillingTeamForApiKey(apiKey.id)?.id ?? null;
const tryImport = async (f: unknown, passphrase?: string) => {
  try {
    await backup.applySettingsBackup(f as never, passphrase ? { passphrase } : {});
    return "ok";
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
};

// ── Export without secrets ──────────────────────────────────────────────
const plain = await backup.buildSettingsBackup({});
const plainText = JSON.stringify(plain);
check(
  "a backup without secrets holds no credential",
  secretsIn(plainText).length === 0,
  secretsIn(plainText)
    .map((v) => v.slice(0, 6))
    .join(",")
);
check(
  "it lists the accounts, the combo, the key and the settings",
  plain.providers.length === 2 &&
    plain.combos.some((c) => c.name === "backup-combo") &&
    plain.apiKeys.some((k) => k.name === "backup-client") &&
    plain.settings.stickyRoundRobinLimit === 7 &&
    !("secrets" in plain),
  `providers ${plain.providers.length}, combos ${plain.combos.length}, keys ${plain.apiKeys.length}`
);
const plainOpenai = plain.providers.find((p) => p.id === openai.id) || {};
const plainKiro = plain.providers.find((p) => p.id === kiro.id) || {};
check(
  "an account says which credentials it has, without them",
  plainOpenai.hasApiKey === true &&
    plainKiro.hasAccessToken === true &&
    plainKiro.hasRefreshToken === true &&
    !("apiKey" in plainOpenai)
);
check(
  "secret settings are named, not given; the password is never in the file",
  (plain.secretSettings || []).includes("qdrantApiKey") &&
    !("qdrantApiKey" in plain.settings) &&
    !("password" in plain.settings)
);
const plainNode = plain.providerNodes.find((n) => n.id === node.id) || {};
check(
  "a node keeps its paths and shows its header names, never their values",
  plainNode.chatPath === "/api/chat" &&
    JSON.stringify(plainNode.customHeaderNames) ===
      JSON.stringify(["cf-aig-authorization", "X-Org"]) &&
    !("customHeaders" in plainNode),
  JSON.stringify(Object.keys(plainNode))
);
check(
  "the file passes its own schema",
  backup.settingsBackupFileSchema.safeParse(JSON.parse(plainText)).success
);

// "Hide paid models" hides steps in the dashboard; the backup still carries every combo whole.
await updateSettings({ hidePaidModels: true } as never);
const hidden = await backup.buildSettingsBackup({});
await updateSettings({ hidePaidModels: false } as never);
const hiddenSteps = (hidden.combos.find((c) => c.id === combo.id)?.models ?? []) as Array<
  Record<string, unknown>
>;
check(
  "with paid models hidden, a combo keeps its paid steps in the backup",
  hiddenSteps.length === 1 && hiddenSteps[0]?.model === "openai/gpt-4o-mini",
  JSON.stringify(hiddenSteps.map((step) => step.model))
);

// ── Export with secrets ─────────────────────────────────────────────────
check(
  "secrets without a passphrase are refused by the request schema",
  !backup.settingsBackupExportSchema.safeParse({ includeSecrets: true }).success &&
    !backup.settingsBackupExportSchema.safeParse({ includeSecrets: true, passphrase: "short" })
      .success
);
const sealed = await backup.buildSettingsBackup({ includeSecrets: true, passphrase: PASSPHRASE });
const sealedText = JSON.stringify(sealed);
check(
  "with secrets, they are sealed: still no credential in clear",
  Boolean(sealed.secrets) && secretsIn(sealedText).length === 0
);

// ── Import: wipe what the backup holds, bring it back ───────────────────
const wipe = async () => {
  db.prepare("DELETE FROM provider_connections").run();
  db.prepare("DELETE FROM provider_nodes WHERE id = ?").run(node.id);
  await deleteCombo(combo.id);
  for (const k of await getClientApiKeys()) await deleteApiKey(String(k.id));
  db.prepare("DELETE FROM api_key_billing_team_history").run();
  db.prepare("DELETE FROM teams").run();
  await updateSettings({ qdrantApiKey: "", stickyRoundRobinLimit: 3 } as never);
  invalidateDbCache();
};
const file = backup.settingsBackupFileSchema.parse(JSON.parse(sealedText));

// ── Import over the same install: nothing it already has is lost ─────────
const same = await tryImport(file);
check(
  "an import into the same install keeps the combo mappings and the whole node",
  same === "ok" && mappings() === 1 && nodeWhole(),
  JSON.stringify({ same, mappings: mappings(), paths: nodePathsBack(), node: nodeWhole() })
);
const sameSealed = await tryImport(file, PASSPHRASE);
check(
  "with the passphrase too, and the key keeps its team",
  sameSealed === "ok" && mappings() === 1 && nodeWhole() && keyTeam() === team.id,
  JSON.stringify({
    sameSealed,
    mappings: mappings(),
    node: nodeWhole(),
    team: keyTeam() === team.id,
  })
);

// A file from another install: the same combo and team names under other ids.
const SECRETS_AD = "trouteai-settings-backup/1/secrets";
const OTHER_COMBO = "other-install-combo";
const OTHER_TEAM = "other-install-team";
const opened = (await openSealedJson(file.secrets!, PASSPHRASE, SECRETS_AD)) as Record<
  string,
  unknown
>;
const otherBindings = (
  (opened.apiKeyBillingTeamHistory as Array<Record<string, unknown>>) ?? []
).map((binding) => ({ ...binding, teamId: OTHER_TEAM }));
const otherCombos = backup.settingsBackupFileSchema.parse({
  ...JSON.parse(plainText),
  combos: file.combos.map((c) => (c.id === combo.id ? { ...c, id: OTHER_COMBO } : c)),
});
const otherCombo = await tryImport(otherCombos);
const comboIds = (await getCombos()).filter((c) => c.name === "backup-combo").map((c) => c.id);
check(
  "a combo of the same name from another install takes the local id and keeps its mappings",
  otherCombo === "ok" && comboIds.join() === combo.id && mappings() === 1,
  JSON.stringify({
    otherCombo,
    combos: comboIds.length,
    local: comboIds[0] === combo.id,
    mappings: mappings(),
  })
);
const otherTeams = backup.settingsBackupFileSchema.parse({
  ...JSON.parse(sealedText),
  teams: (file.teams ?? []).map((t) =>
    t.id === team.id ? { ...t, id: OTHER_TEAM, name: "Backup-Team" } : t
  ),
  secrets: await sealJson(
    { ...opened, apiKeyBillingTeamHistory: otherBindings },
    PASSPHRASE,
    SECRETS_AD
  ),
});
const otherTeam = await tryImport(otherTeams, PASSPHRASE);
const teamIds = (
  db.prepare("SELECT id FROM teams WHERE name = 'backup-team' COLLATE NOCASE").all() as Array<{
    id: string;
  }>
).map((t) => t.id);
check(
  "a team of the same name from another install takes the local team, nothing fails",
  otherTeam === "ok" && teamIds.join() === team.id && keyTeam() === team.id,
  JSON.stringify({
    otherTeam,
    teams: teamIds.length,
    local: teamIds[0] === team.id,
    team: keyTeam() === team.id,
  })
);

await wipe();
let wrong = "no error";
try {
  await backup.applySettingsBackup(file, { passphrase: "not the passphrase at all" });
} catch (error) {
  wrong = error instanceof SealedPayloadError ? "sealed error" : String(error);
}
check(
  "a wrong passphrase writes nothing and says so",
  wrong === "sealed error" && (await getProviderConnections()).length === 0,
  wrong
);

const partial = await backup.applySettingsBackup(file);
check(
  "without the passphrase: settings and combos come back, accounts and keys wait for it",
  partial.secrets === "skipped" &&
    partial.providers === 0 &&
    (await getCombos()).some((c) => c.name === "backup-combo") &&
    (await getSettings()).stickyRoundRobinLimit === 7 &&
    (await getProviderConnections()).length === 0,
  JSON.stringify({ secrets: partial.secrets, providers: partial.providers })
);
check(
  "without the passphrase: a deleted node comes back with its paths, its header values wait",
  nodePathsBack() && nodeHeaders() === null,
  JSON.stringify({ paths: nodePathsBack(), headers: Object.keys(nodeHeaders() ?? {}) })
);

await wipe();
const full = await backup.applySettingsBackup(file, { passphrase: PASSPHRASE });
const restored = (await getProviderConnections()) as Array<Record<string, unknown>>;
const rOpenai = restored.find((c) => c.id === openai.id) || {};
const rKiro = restored.find((c) => c.id === kiro.id) || {};
check(
  "with the passphrase: every account comes back with its credentials",
  full.secrets === "restored" &&
    rOpenai.apiKey === API_KEY &&
    rKiro.accessToken === ACCESS &&
    rKiro.refreshToken === REFRESH &&
    JSON.stringify(rOpenai.providerSpecificData || {}).includes(EXTRA_KEY),
  `secrets ${full.secrets}, accounts ${restored.length}`
);
const keys = (await getClientApiKeys()) as Array<Record<string, unknown>>;
check(
  "with the passphrase: a deleted node comes back whole, header values included",
  nodeWhole(),
  JSON.stringify({ paths: nodePathsBack(), headers: Object.keys(nodeHeaders() ?? {}) })
);
check(
  "with the passphrase: the key bills to its team again",
  keyTeam() === team.id,
  JSON.stringify({ team: keyTeam() })
);
check(
  "the API key and the secret setting come back",
  keys.some((k) => k.id === apiKey.id && k.key === apiKey.key) &&
    (await getSettings()).qdrantApiKey === QDRANT &&
    (await getCombos()).some((c) => c.name === "backup-combo")
);

// The sealed part is bound to its file: moved under another format it does not open.
let moved = "opened";
try {
  const { openSealedJson } = await import("../../src/lib/transfer/sealedPayload.ts");
  await openSealedJson(file.secrets!, PASSPHRASE, "trouteai-provider-transfer/1");
} catch (error) {
  moved = error instanceof SealedPayloadError ? "refused" : String(error);
}
check("the sealed part opens only as part of a settings backup", moved === "refused", moved);

// ── The safety copy: always made before the first write ─────────────────
const BACKUP_DIR = DB_BACKUPS_DIR!;
const safetyCopies = () =>
  fs.existsSync(BACKUP_DIR) && fs.statSync(BACKUP_DIR).isDirectory()
    ? fs.readdirSync(BACKUP_DIR).filter((f) => f.endsWith("_pre-settings-backup-import.sqlite"))
    : [];
const backupCombo = async () => (await getCombos()).some((c) => c.name === "backup-combo");
await wipe();
const copiesBefore = safetyCopies();
const withCopy = await tryImport(file);
const newCopies = safetyCopies().filter((f) => !copiesBefore.includes(f));
let comboInCopy: number | null = null;
if (newCopies.length === 1) {
  const copyDb = tryOpenSync(path.join(BACKUP_DIR, newCopies[0]), { readonly: true });
  try {
    comboInCopy = Number(
      (
        copyDb
          ?.prepare("SELECT count(*) AS n FROM combos WHERE name = 'backup-combo'")
          .get() as { n: number } | undefined
      )?.n ?? -1
    );
  } finally {
    copyDb?.close();
  }
}
check(
  "with routine backups off, an import first leaves a copy of the database as it was",
  withCopy === "ok" && newCopies.length === 1 && comboInCopy === 0 && (await backupCombo()),
  JSON.stringify({ withCopy, copies: newCopies.length, comboInCopy })
);

// A copy that cannot be written (the backup folder is a file): the import refuses, writes nothing.
await wipe();
const movedDir = `${BACKUP_DIR}.moved`;
fs.mkdirSync(BACKUP_DIR, { recursive: true });
fs.renameSync(BACKUP_DIR, movedDir);
fs.writeFileSync(BACKUP_DIR, "not a folder");
const noCopy = await tryImport(file);
const unchanged =
  !(await backupCombo()) && (await getSettings()).stickyRoundRobinLimit === 3 && !nodeRow();
fs.unlinkSync(BACKUP_DIR);
fs.renameSync(movedDir, BACKUP_DIR);
check(
  "when the safety copy cannot be made, the import refuses and changes nothing",
  noCopy !== "ok" && /safety copy/i.test(noCopy) && unchanged,
  JSON.stringify({ noCopy, unchanged })
);

// ── The routes: operator only, also with login off ──────────────────────
const { classifyRoute } = await import("../../src/server/authz/classify.ts");
const { isAlwaysProtectedPath } = await import("../../src/server/authz/routeGuard.ts");
for (const route of ["/api/settings/backup/export", "/api/settings/backup/import"]) {
  const routeClass = classifyRoute(route, "POST").routeClass;
  check(
    `${route} needs a sign-in, even with login off`,
    routeClass === "MANAGEMENT" && isAlwaysProtectedPath(route),
    `${routeClass}, always protected ${isAlwaysProtectedPath(route)}`
  );
}

say(failed ? `${failed} failed` : "all passed");
process.exit(failed ? 1 : 0);
