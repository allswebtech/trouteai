// API keys and the Redis auth cache (REDIS_URL set; Redis is a stand-in here, no network):
// - a Redis entry never authorizes a key on its own: a key revoked, turned off or deleted in
//   SQLite is refused even while a stale "valid" entry for it is still in Redis;
// - a valid key still validates, and the check makes no Redis call at all (nothing reads the
//   entry, so it is not written); revoking a key still deletes its entry, for an older release
//   that shares the same Redis during a deploy;
// - DISABLE_SQLITE_AUTO_BACKUP=true no longer switches the API-key rate limiter and the auth cache
//   into test mode: with Redis configured, the limiter keeps using Redis, so replicas share limits.
// Run from the repository root:
//   DATA_DIR=$(mktemp -d) npx tsx --tsconfig tsconfig.json tests/checks/check-cache-redis-auth.mts
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { register } from "node:module";
import { pathToFileURL } from "node:url";

process.on("warning", () => {});
for (const k of ["log", "info", "warn", "debug", "error"] as const) console[k] = () => {};

// A stand-in for the `ioredis` package: an in-memory store that records its calls.
const fakeDir = fs.mkdtempSync(path.join(os.tmpdir(), "trouteai-fake-redis-"));
const fakeFile = path.join(fakeDir, "fake-ioredis.mjs");
fs.writeFileSync(
  fakeFile,
  `const g = globalThis;
g.__fakeRedis ??= { store: new Map(), calls: [] };
export default class FakeRedis {
  on() { return this; }
  async get(k) { g.__fakeRedis.calls.push(["get", k]); return g.__fakeRedis.store.get(k) ?? null; }
  async set(k, v) { g.__fakeRedis.calls.push(["set", k]); g.__fakeRedis.store.set(k, v); return "OK"; }
  async del(k) { g.__fakeRedis.calls.push(["del", k]); g.__fakeRedis.store.delete(k); return 1; }
  async eval(_s, _n, key) { g.__fakeRedis.calls.push(["eval", key]); return [1, 0]; }
}
`
);
const hook = `export async function resolve(specifier, context, next) {
  if (specifier === "ioredis") return { url: ${JSON.stringify(pathToFileURL(fakeFile).href)}, shortCircuit: true };
  return next(specifier, context);
}`;
register(`data:text/javascript,${encodeURIComponent(hook)}`);

(globalThis as Record<string, unknown>).__fakeRedis = { store: new Map(), calls: [] };
process.env.API_KEY_SECRET ||= "check-cache-redis-auth-secret";
process.env.REDIS_URL = "redis://stand-in:6379";
process.env.DISABLE_SQLITE_AUTO_BACKUP = "true";
delete process.env.TROUTEAI_DISABLE_REDIS_AUTH_CACHE;
if (process.env.NODE_ENV === "test") delete process.env.NODE_ENV;

const apiKeys = await import("../../src/lib/db/apiKeys.ts");
const { getDbInstance } = await import("../../src/lib/db/core.ts");
const { checkRateLimit } = await import("../../src/shared/utils/rateLimiter.ts");

const fake = () =>
  (globalThis as unknown as { __fakeRedis: { store: Map<string, string>; calls: string[][] } })
    .__fakeRedis;

let failed = 0;
const check = (name: string, ok: boolean, detail = "") => {
  if (!ok) failed++;
  process.stdout.write(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}\n`);
};

const db = getDbInstance() as unknown as {
  prepare: (sql: string) => {
    run: (...a: unknown[]) => unknown;
    get: (...a: unknown[]) => unknown;
  };
};
const keyHashOf = (id: string) =>
  (db.prepare("SELECT key_hash FROM api_keys WHERE id = ?").get(id) as { key_hash: string })
    .key_hash;
// What an older release (or a late write) leaves in Redis: an entry that says the key is valid.
const plantStaleValidEntry = (id: string) =>
  fake().store.set(
    `auth:api_key:${keyHashOf(id)}`,
    JSON.stringify({ id, isBanned: false, isActive: true, expiresAt: null, revokedAt: null })
  );
const fresh = async (name: string) =>
  (await apiKeys.createApiKey(name, `machine-${name}`)) as { id: string; key: string };

// Each case: a key that validates (so Redis holds a "valid" entry), then SQLite changes behind
// Redis's back (as when the eviction failed or a late write brought the entry back).
const cases: Array<[string, (id: string) => void]> = [
  [
    "revoked",
    (id) =>
      db
        .prepare("UPDATE api_keys SET revoked_at = ? WHERE id = ?")
        .run(new Date().toISOString(), id),
  ],
  ["turned off", (id) => db.prepare("UPDATE api_keys SET is_active = 0 WHERE id = ?").run(id)],
  ["deleted", (id) => db.prepare("DELETE FROM api_keys WHERE id = ?").run(id)],
];
for (const [label, change] of cases) {
  const k = await fresh(label.replace(" ", "-"));
  apiKeys.clearApiKeyCaches();
  const callsBefore = fake().calls.length;
  check(`${label}: the key validates first`, (await apiKeys.validateApiKey(k.key)) === true);
  check(
    `${label}: the check makes no Redis call (DISABLE_SQLITE_AUTO_BACKUP=true)`,
    fake().calls.length === callsBefore
  );
  plantStaleValidEntry(k.id);
  change(k.id);
  apiKeys.clearApiKeyCaches();
  check(
    `${label} in SQLite: refused although Redis still says valid`,
    (await apiKeys.validateApiKey(k.key)) === false
  );
}
check(
  "validation never reads Redis to authorize",
  !fake().calls.some(([op, key]) => op === "get" && key.startsWith("auth:api_key:"))
);
{
  const k = await fresh("revoke-api");
  plantStaleValidEntry(k.id);
  const entry = `auth:api_key:${keyHashOf(k.id)}`;
  await apiKeys.revokeApiKey(k.id);
  check(
    "revoking a key deletes its Redis entry",
    !fake().store.has(entry) && fake().calls.some(([op, key]) => op === "del" && key === entry)
  );
}
check("an unknown key is refused", (await apiKeys.validateApiKey("sk-not-a-key-0000")) === false);

// The limiter uses Redis although DISABLE_SQLITE_AUTO_BACKUP=true.
const before = fake().calls.filter(([op]) => op === "eval").length;
const result = await checkRateLimit("key-rl", [{ limit: 5, window: 60 }]);
const after = fake().calls.filter(([op]) => op === "eval").length;
check(
  "the rate limiter asks Redis",
  result.allowed === true && after === before + 1,
  `${before} -> ${after}`
);

fs.rmSync(fakeDir, { recursive: true, force: true });
process.stdout.write(failed ? `\n${failed} check(s) FAILED\n` : "\nAll checks passed\n");
process.exit(failed ? 1 : 0);
