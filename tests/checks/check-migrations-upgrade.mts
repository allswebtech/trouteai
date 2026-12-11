// The migrations taken from upstream on top of ours: their numbers leave ours alone, they only
// add (no dropped or renamed column, no deleted connection, key or combo), and a database made
// with the 1.1.13 file set (001-137) upgrades with its data kept. In-process, no server.
//
//   DATA_DIR=$(mktemp -d) npx tsx --tsconfig tsconfig.json tests/checks/check-migrations-upgrade.mts
import fs from "node:fs";
import path from "node:path";

let failed = 0;
const check = (name: string, ok: boolean, detail = "") => {
  if (!ok) failed++;
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`);
};

const SRC = path.resolve("src/lib/db/migrations");
const all = fs.readdirSync(SRC).filter((f) => /^\d+_.+\.sql$/.test(f));
const version = (f: string) => f.slice(0, f.indexOf("_"));
const isOld = (f: string) => version(f).length === 3 && Number(version(f)) <= 137;
const code = (f: string) =>
  fs
    .readFileSync(path.join(SRC, f), "utf8")
    .replace(/--[^\n]*/g, "")
    .replace(/\/\*[\s\S]*?\*\//g, "");

// 1. numbering: ours keep their slots, no two files share one
const ours = [
  "134_call_logs_fallback.sql",
  "135_api_key_default_priority.sql",
  "136_cache_metrics.sql",
  "137_semantic_cache_original_cost.sql",
];
check(
  "our 134-137 keep their numbers",
  ours.every((f) => all.includes(f)),
  ours.filter((f) => !all.includes(f)).join(", ")
);
const versions = all.map(version);
const dups = versions.filter((v, i) => versions.indexOf(v) !== i && v !== "041");
check("no two files share a version", dups.length === 0, dups.join(", "));
check(
  "the numbered set ends at 245",
  versions.filter((v) => v.length === 3).sort().at(-1) === "245"
);

// 2. the new files only add
const added = all.filter((f) => !isOld(f));
const offending: string[] = [];
for (const f of added) {
  const sql = code(f);
  if (/ALTER\s+TABLE\s+\S+\s+(DROP|RENAME\s+COLUMN)\b/i.test(sql)) offending.push(`${f}: drops or renames a column`);
  if (/DELETE\s+FROM\s+(provider_connections|registered_keys|api_keys|combos|provider_key_limits|usage_history|call_logs)\b/i.test(sql))
    offending.push(`${f}: deletes user rows`);
  for (const m of sql.matchAll(/DROP\s+TABLE\s+(?:IF\s+EXISTS\s+)?([\w.]+)/gi)) {
    const t = m[1].toLowerCase();
    const temp = t.startsWith("temp.") || new RegExp(`CREATE\\s+TEMP\\s+TABLE\\s+${t}\\b`, "i").test(sql);
    const rebuilt = new RegExp(`RENAME\\s+TO\\s+${t}\\b`, "i").test(sql);
    if (!temp && !rebuilt) offending.push(`${f}: drops table ${t}`);
  }
  if (/\bRENAME\s+TO\b/i.test(sql) && !/DROP\s+TABLE/i.test(sql)) offending.push(`${f}: renames a table`);
}
check("the added files drop, rename or delete nothing of the user's", offending.length === 0, offending.join("; "));

// 3. a database with the 1.1.13 file set, with data, upgraded to the full set
const dir = fs.mkdtempSync(path.join(process.env.DATA_DIR || ".", "mig-"));
for (const f of all.filter(isOld)) fs.copyFileSync(path.join(SRC, f), path.join(dir, f));
process.env.TROUTEAI_MIGRATIONS_DIR = dir;
const { getDbInstance } = await import("../../src/lib/db/core.ts");
const { runMigrations } = await import("../../src/lib/db/migrationRunner.ts");

type Db = {
  prepare: (sql: string) => { all: (...a: unknown[]) => any[]; get: (...a: unknown[]) => any; run: (...a: unknown[]) => any };
  exec: (sql: string) => void;
};
const db = getDbInstance() as unknown as Db;
const ledgerBefore = (db.prepare("SELECT COUNT(*) AS n FROM _trouteai_migrations").get() as { n: number }).n;
check("the 1.1.13 file set applies", ledgerBefore === all.filter(isOld).length, `${ledgerBefore} rows`);

function ins(table: string, vals: Record<string, unknown>) {
  const cols = db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string; type: string; notnull: number; dflt_value: unknown; pk: number }>;
  for (const c of cols) {
    if (c.name in vals || (c.pk && /INT/i.test(c.type))) continue;
    if (c.notnull && c.dflt_value == null) vals[c.name] = /INT|REAL|NUM/i.test(c.type) ? 0 : `${table}-${c.name}`;
  }
  const keys = Object.keys(vals);
  db.prepare(`INSERT INTO ${table} (${keys.join(",")}) VALUES (${keys.map((k) => "@" + k).join(",")})`).run(vals);
}
const conn = (id: string, provider: string, extra: Record<string, unknown> = {}) =>
  ins("provider_connections", { id, provider, auth_type: "apikey", name: id, api_key: "sk-x", is_active: 1, ...extra });
conn("c-openai", "openai");
conn("c-windsurf", "windsurf");
conn("c-freepik", "freepik");
conn("c-puter", "puter");
conn("c-opencode", "opencode", { api_key: null, auth_type: "noauth" });
conn("c-qwen", "qwen-web", { auth_type: "cookie" });
conn("c-chatgpt", "chatgpt-web", { auth_type: "cookie" });
conn("c-cgpt", "cgpt-web", { auth_type: "cookie" });
ins("api_keys", { id: "k-open", name: "open", key: "sk-1", allowed_combos: "[]" });
ins("api_keys", { id: "k-null", name: "null", key: "sk-2", allowed_combos: null });
ins("api_keys", { id: "k-bad", name: "bad", key: "sk-3", allowed_combos: "not json" });
ins("api_keys", { id: "k-narrow", name: "narrow", key: "sk-4", allowed_combos: '["work"]', allowed_models: '["openai/gpt-4o"]' });
ins("api_key_token_limits", { id: "tl1", api_key_id: "k-open", scope_type: "global", scope_value: "", token_limit: 1000, reset_interval: "monthly" });
ins("api_key_token_counters", { limit_id: "tl1", window_start: "2026-12-01", tokens_used: 42 });
ins("api_key_token_limit_reset_logs", { id: 1, limit_id: "tl1", reset_at: "2026-12-01", prev_tokens: 7, window_start: "2026-11-01" });
ins("model_capability_overrides", { provider: "openai", model_id: "m1", override_key: "max_token", override_value: "4096", refreshed_at: "2026-12-01" });
ins("model_capability_overrides", { provider: "openai", model_id: "m2", override_key: "max_token", override_value: "1", refreshed_at: "2026-12-01" });
ins("model_capability_overrides", { provider: "openai", model_id: "m2", override_key: "max_output_tokens", override_value: "2", refreshed_at: "2026-12-01" });
ins("key_value", { namespace: "syncedAvailableModels", key: "openai:c-openai", value: "[]" });
ins("key_value", { namespace: "syncedAvailableModels", key: "openai:c-gone", value: "[]" });
db.prepare("UPDATE cache_metrics SET value = 5 WHERE key = 'hits'").run();

for (const f of added) fs.copyFileSync(path.join(SRC, f), path.join(dir, f));
let applied = -1;
let error = "";
try {
  applied = runMigrations(db as never);
} catch (e) {
  error = String((e as Error)?.message || e);
}
check("the full set applies on top", applied === added.length, error || `${applied} of ${added.length}`);
check("a second run applies nothing", runMigrations(db as never) === 0);

const rows = (sql: string) => JSON.stringify(db.prepare(sql).all());
check(
  "max_token stays, max_output_tokens is added and an existing one is not replaced",
  rows("SELECT model_id, override_key, override_value FROM model_capability_overrides ORDER BY model_id, override_key") ===
    JSON.stringify([
      { model_id: "m1", override_key: "max_output_tokens", override_value: "4096" },
      { model_id: "m1", override_key: "max_token", override_value: "4096" },
      { model_id: "m2", override_key: "max_output_tokens", override_value: "2" },
      { model_id: "m2", override_key: "max_token", override_value: "1" },
    ])
);
const keys = rows("SELECT id, allowed_combos, model_access_mode FROM api_keys ORDER BY id");
check(
  "keys without a combo list (empty, null, malformed) keep every combo, a list stays as it was",
  keys ===
    JSON.stringify([
      { id: "k-bad", allowed_combos: '["combo/*"]', model_access_mode: "all" },
      { id: "k-narrow", allowed_combos: '["work"]', model_access_mode: "restricted" },
      { id: "k-null", allowed_combos: '["combo/*"]', model_access_mode: "all" },
      { id: "k-open", allowed_combos: '["combo/*"]', model_access_mode: "all" },
    ]),
  keys
);
const limits = rows("SELECT id, token_limit, reset_interval, metric FROM api_key_token_limits") +
  rows("SELECT limit_id, tokens_used FROM api_key_token_counters") +
  rows("SELECT id, prev_tokens FROM api_key_token_limit_reset_logs");
check(
  "a token limit, its counter and its reset log survive both table rebuilds",
  limits ===
    '[{"id":"tl1","token_limit":1000,"reset_interval":"monthly","metric":"total"}][{"limit_id":"tl1","tokens_used":42}][{"id":1,"prev_tokens":7}]',
  limits
);
const conns = Object.fromEntries(
  (db.prepare("SELECT id, provider, is_active FROM provider_connections").all() as Array<{ id: string; provider: string; is_active: number }>).map((r) => [r.id, `${r.provider}:${r.is_active}`])
);
check(
  "connections of renamed and removed providers keep their rows and ids",
  ["c-windsurf:windsurf:1", "c-freepik:freepik:1", "c-puter:puter:1", "c-opencode:opencode:1", "c-openai:openai:1"].every((s) => {
    const [id, ...v] = s.split(":");
    return conns[id] === v.join(":");
  }),
  JSON.stringify(conns)
);
check("a retired provider's connection is kept and set inactive", conns["c-qwen"] === "qwen-web:0", conns["c-qwen"]);
const chatgptRows = Object.fromEntries(
  (db.prepare("SELECT id, is_active, last_error FROM provider_connections WHERE id IN ('c-chatgpt', 'c-cgpt')").all() as Array<{ id: string; is_active: number; last_error: string | null }>).map((r) => [r.id, r])
);
check(
  "an older ChatGPT Web account stays off and says to sign in again on the ChatGPT Web card",
  chatgptRows["c-chatgpt"]?.is_active === 0 &&
    /^Sign in again on the ChatGPT Web card/.test(chatgptRows["c-chatgpt"]?.last_error ?? "") &&
    !/retired/i.test(chatgptRows["c-chatgpt"]?.last_error ?? ""),
  JSON.stringify(chatgptRows["c-chatgpt"])
);
check(
  "an account of the retired cgpt-web id keeps the retired text",
  chatgptRows["c-cgpt"]?.is_active === 0 && chatgptRows["c-cgpt"]?.last_error === "Provider integration retired from TRouteAI",
  JSON.stringify(chatgptRows["c-cgpt"])
);
check(
  "only the model list of a connection that no longer exists is purged",
  rows("SELECT key FROM key_value WHERE namespace = 'syncedAvailableModels' ORDER BY key") === '[{"key":"openai:c-openai"}]'
);
check("our cache counters keep their values", (db.prepare("SELECT value FROM cache_metrics WHERE key = 'hits'").get() as { value: number }).value === 5);
const tables = new Set((db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as Array<{ name: string }>).map((r) => r.name));
const removed = ["radar_settings", "radar_feed_cache", "launch_sessions", "xp_action_counts", "cloud_agent_tasks", "server_tool_executions", "daily_check_in_attempts"].filter((t) => tables.has(t));
check("no table of a removed feature", removed.length === 0, removed.join(", "));

// 4. a JSON backup with usage rows imports into a fresh database opened by the real path
// (migrations plus the schema healers), as at startup and in the settings import
const { closeDbInstance, SQLITE_FILE } = await import("../../src/lib/db/core.ts");
const { runJsonMigration } = await import("../../src/lib/db/jsonMigration.ts");
closeDbInstance();
for (const suffix of ["", "-wal", "-shm"]) fs.rmSync(`${SQLITE_FILE}${suffix}`, { force: true });
let importError = "";
let imported = -1;
let usage = "";
try {
  const fresh = getDbInstance() as unknown as Db;
  const ledger = (fresh.prepare("SELECT COUNT(*) AS n FROM _trouteai_migrations").get() as { n: number }).n;
  check("a fresh database gets every migration", ledger === all.length, `${ledger} of ${all.length}`);
  imported = runJsonMigration(fresh as never, {
    usageHistory: [
      { id: 1, provider: "openai", model: "gpt-4o", tokensInput: 10, tokensOutput: 5, timestamp: "2026-12-01T00:00:00.000Z" },
    ],
  }).usageHistory;
  usage = JSON.stringify(fresh.prepare("SELECT id, provider, model, tokens_input, tokens_output FROM usage_history").all());
} catch (e) {
  importError = String((e as Error)?.message || e);
}
check(
  "a JSON backup with a usage row imports it",
  imported === 1 && usage === '[{"id":1,"provider":"openai","model":"gpt-4o","tokens_input":10,"tokens_output":5}]',
  importError || usage
);

console.log(failed === 0 ? "PASS  check-migrations-upgrade" : `FAIL  ${failed} case(s)`);
process.exit(failed === 0 ? 0 : 1);
