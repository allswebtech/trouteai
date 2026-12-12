// Stored values made by the digest helpers (open-sse/utils/digests.ts) keep working for data of
// earlier versions. api_keys: an earlier version kept the raw key and `key_hash` = SHA-256 hex of
// it; the api-keys backfill rehashes such a row to the keyed `h2.<kid>.` form at first use, the
// key authenticates before and after, an import of the same key is refused as a duplicate before
// and after, a scrubbed system key keeps its unusable hash, and another API_KEY_SECRET rehashes
// every row. Proxy node identities are keyed with the install key. Media owner tags keep the
// bytes of earlier versions. In-process, a throwaway database, no network:
//   sh tests/checks/run.sh check-digest-stored-values.mts
for (const level of ["log", "info", "debug", "warn"] as const) console[level] = () => {};
process.env.API_KEY_SECRET = "fake-check-secret-digest-one-000000";

const { getDbInstance } = await import("../../src/lib/db/core.ts");
const { ensureApiKeyFallbackColumns } = await import("../../src/lib/db/apiKeyColumnFallbacks.ts");
const apiKeys = await import("../../src/lib/db/apiKeys.ts");
const { importApiKey, ApiKeyImportConflictError } =
  await import("../../src/lib/db/apiKeyImport.ts");
const { currentApiKeyHashPrefix, isCurrentApiKeyHash } =
  await import("../../src/lib/db/apiKeys/lookupHash.ts");
const { nodeIdentity } = await import("../../src/lib/proxySubscription/coreConfig/model.ts");
const { mediaOwnerTagFor } = await import("../../src/lib/media/mediaStore.ts");

let failed = 0;
const check = (name: string, ok: boolean, detail = "") => {
  if (!ok) failed++;
  process.stdout.write(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}\n`);
};

// A key as an earlier version stored it: the raw key, and the SHA-256 hex of it written out here.
const OLD_KEY = "sk-fake-old-form-key-0000000000000000000000";
const OLD_KEY_SHA256 = "29d13d57f0c2544f16028da038fc3120264986f61db1dc0d85f396d2f3e62d5c";
const OLD_ID = "00000000-0000-4000-8000-0000000000a1";
const SCRUBBED_ID = "00000000-0000-4000-8000-0000000000a2";
const SCRUBBED_MARKER = `scrubbed-system-key:${SCRUBBED_ID}`;
const SCRUBBED_HASH = "ab".repeat(32);

const db = getDbInstance();
ensureApiKeyFallbackColumns(db);
const insert = db.prepare(
  "INSERT INTO api_keys (id, name, key, machine_id, created_at, key_hash, key_prefix, source) VALUES (?, ?, ?, ?, ?, ?, ?, ?)"
);
insert.run(
  OLD_ID,
  "old form",
  OLD_KEY,
  "fake-machine-0001",
  new Date().toISOString(),
  OLD_KEY_SHA256,
  OLD_KEY.slice(0, 12),
  "manual" // the default an earlier version's row gets from the migration that adds the column
);
insert.run(
  SCRUBBED_ID,
  "scrubbed system",
  SCRUBBED_MARKER,
  null,
  new Date().toISOString(),
  SCRUBBED_HASH,
  "",
  "system"
);
const hashOf = (id: string) =>
  (db.prepare("SELECT key_hash FROM api_keys WHERE id = ?").get(id) as { key_hash: string | null })
    ?.key_hash ?? null;

const refusedAsDuplicate = () => {
  try {
    importApiKey({ name: "again", key: OLD_KEY } as never, "fake-machine-0002");
    return false;
  } catch (error) {
    return error instanceof ApiKeyImportConflictError;
  }
};

// ── api_keys: an earlier version's row ────────────────────────────────────────────────────────
check("import of the old-form key is refused as a duplicate before the pass", refusedAsDuplicate());
check("the refused import left the old row as it was", hashOf(OLD_ID) === OLD_KEY_SHA256);
check("the old-form key authenticates", (await apiKeys.validateApiKey(OLD_KEY)) === true);
const migrated = hashOf(OLD_ID);
check(
  "the row now holds the keyed form under this install's prefix",
  typeof migrated === "string" &&
    migrated.startsWith(currentApiKeyHashPrefix()) &&
    /^h2\.[0-9a-f]{8}\.[0-9a-f]{64}$/.test(migrated) &&
    isCurrentApiKeyHash(migrated),
  String(migrated?.slice(0, 12))
);
check(
  "a second lookup, past every cache, hits the migrated row",
  (await apiKeys.validateApiKey(OLD_KEY, { bypassCache: true })) === true &&
    hashOf(OLD_ID) === migrated
);
check("import of the same key is refused as a duplicate after the pass", refusedAsDuplicate());
check("a wrong key does not authenticate", (await apiKeys.validateApiKey(`${OLD_KEY}x`)) === false);

// ── a scrubbed system key stays unusable ──────────────────────────────────────────────────────
check("the scrubbed system row keeps its hash", hashOf(SCRUBBED_ID) === SCRUBBED_HASH);
check(
  "the scrub marker does not authenticate",
  (await apiKeys.getPresentedApiKeyStatus(SCRUBBED_MARKER, { bypassCache: true })) === "invalid" &&
    hashOf(SCRUBBED_ID) === SCRUBBED_HASH
);

// ── a key made by this version ────────────────────────────────────────────────────────────────
const created = (await apiKeys.createApiKey("new form", "fake-machine-0003")) as unknown as {
  id: string;
  key: string;
};
check("a new key is stored in the keyed form", isCurrentApiKeyHash(hashOf(created.id)));
check(
  "a new key authenticates",
  (await apiKeys.validateApiKey(created.key, { bypassCache: true })) === true
);

// ── another API_KEY_SECRET: the same pass rehashes every row ──────────────────────────────────
const nodeSource = {
  kind: "object",
  value: { type: "vmess", server: "node.example.invalid", port: 443, uuid: "fake-uuid-0001" },
} as const;
const nodeId1 = nodeIdentity(nodeSource as never);
const firstPrefix = currentApiKeyHashPrefix();
process.env.API_KEY_SECRET = "fake-check-secret-digest-two-000000";
check("another secret gives another prefix", currentApiKeyHashPrefix() !== firstPrefix);
check(
  "the old-form key still authenticates after the secret changed",
  (await apiKeys.validateApiKey(OLD_KEY, { bypassCache: true })) === true &&
    (hashOf(OLD_ID) ?? "").startsWith(currentApiKeyHashPrefix())
);
check(
  "a key made under the first secret is rehashed too",
  (await apiKeys.validateApiKey(created.key, { bypassCache: true })) === true &&
    isCurrentApiKeyHash(hashOf(created.id))
);
check("the scrubbed system row still keeps its hash", hashOf(SCRUBBED_ID) === SCRUBBED_HASH);

// ── proxy node identity: keyed with the install key ───────────────────────────────────────────
const nodeId2 = nodeIdentity(nodeSource as never);
process.env.API_KEY_SECRET = "fake-check-secret-digest-one-000000";
check("a node identity is 64 hex characters", /^[0-9a-f]{64}$/.test(String(nodeId1)));
check("a node identity is stable under one secret", nodeIdentity(nodeSource as never) === nodeId1);
check("a node identity depends on the install key", nodeId2 !== nodeId1);
check(
  "a node identity depends on the node's credential",
  nodeIdentity({
    ...nodeSource,
    value: { ...nodeSource.value, uuid: "fake-uuid-0002" },
  } as never) !== nodeId1
);

// ── media owner tags: the same bytes as earlier versions (SHA-256 hex, first 16) ─────────────
check(
  "a media owner tag keeps its earlier value",
  mediaOwnerTagFor("owner-1") === "391887cbcf922e19"
);

if (failed) {
  process.stdout.write(`${failed} check(s) failed\n`);
  process.exit(1);
}
process.stdout.write("all digest stored-value checks passed\n");
process.exit(0);
