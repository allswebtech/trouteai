// A client key's lookup hash is remembered for a short while once the database found the key
// valid (src/lib/db/apiKeys/lookupHash.ts), so a request does not derive the same keyed id three
// or four times. This check holds the limits of that memory: it holds only keys found valid,
// never a key or anything a key can be rebuilt from, at most API_KEY_REMEMBER_MAX entries, and
// nothing in it outlives the key's removal, expiry, switch-off, a change of its limits or a
// change of API_KEY_SECRET. In-process, its own data folder, no network.
// Run from the repository root:
//   sh tests/checks/run.sh check-api-key-lookup-memory.mts
const SECRET = "fake-check-secret-0000000000000000";
process.env.API_KEY_SECRET = SECRET;
for (const k of ["log", "info", "warn", "debug", "error"] as const) console[k] = () => {};

const keys = await import("../../src/lib/db/apiKeys.ts");
const lookup = await import("../../src/lib/db/apiKeys/lookupHash.ts");
const { keyedId, contentDigest } = await import("../../open-sse/utils/digests.ts");
const { fingerprintCatalogAuthKey } = await import("../../src/app/api/v1/models/catalogCache.ts");

let failed = 0;
const check = (name: string, ok: boolean, detail = "") => {
  if (!ok) failed++;
  process.stdout.write(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}\n`);
};

type Store = { salt: string; entries: Map<string, { hash: string; until: number }> };
const store = () =>
  (globalThis as Record<symbol, Store>)[Symbol.for("trouteai.apiKeyLookupHashes")];
const size = () => store()?.entries.size ?? 0;
const derived = (rawKey: string) =>
  `${lookup.currentApiKeyHashPrefix()}${keyedId("api-key-lookup", rawKey, { key: "install" })}`;
let made = 0;
const make = async (options: { expiresAt?: string } = {}) =>
  (await keys.createApiKey(`memory-${++made}`, "fake-machine-0001", [], options)) as {
    id: string;
    key: string;
  };

// ── Only keys found valid, with the hash the database holds ──────────────────
const a = await make();
check(
  "a new key is not remembered before a check",
  lookup.rememberedApiKeyLookupHash(a.key) === null
);
check("the key is found valid", (await keys.validateApiKey(a.key)) === true);
check(
  "a key found valid is remembered with its lookup hash",
  lookup.rememberedApiKeyLookupHash(a.key) === derived(a.key) && size() === 1,
  `${size()} entries`
);
check(
  "a remembered hash is what a fresh derivation gives",
  lookup.apiKeyLookupHash(a.key) === derived(a.key)
);
const unknown = `sk-${"9".repeat(48)}`;
check("an unknown key is refused", (await keys.validateApiKey(unknown)) === false);
check(
  "an unknown key is never remembered",
  lookup.rememberedApiKeyLookupHash(unknown) === null && size() === 1,
  `${size()} entries`
);

// ── Never the key, nor anything it can be rebuilt from ──────────────────────
{
  const entries = [...store().entries];
  const plainDigests = [contentDigest(a.key), contentDigest(a.key, "base64url")];
  check(
    "the memory holds neither the key nor a plain digest of it, as a lookup or a value",
    entries.length === 1 &&
      entries.every(
        ([at, entry]) =>
          !at.includes(a.key) &&
          !entry.hash.includes(a.key) &&
          !plainDigests.includes(at) &&
          !plainDigests.some((digest) => entry.hash.includes(digest))
      )
  );
}

// ── Nothing outlives a removal, a switch-off, a change of limits, an expiry ──
await keys.deleteApiKey(a.id);
check("removed: the key is forgotten", lookup.rememberedApiKeyLookupHash(a.key) === null);
check("removed: and refused", (await keys.validateApiKey(a.key)) === false);

const b = await make();
await keys.validateApiKey(b.key);
await keys.updateApiKeyPermissions(b.id, { isActive: false });
check("switched off: the key is forgotten", lookup.rememberedApiKeyLookupHash(b.key) === null);
check(
  "switched off: refused and not remembered again",
  (await keys.validateApiKey(b.key)) === false && lookup.rememberedApiKeyLookupHash(b.key) === null
);

const c = await make();
await keys.validateApiKey(c.key);
const cRemembered = lookup.rememberedApiKeyLookupHash(c.key) !== null;
await keys.updateApiKeyPermissions(c.id, { maxRequestsPerDay: 5 });
check(
  "a change of its limits: the key is forgotten",
  cRemembered && lookup.rememberedApiKeyLookupHash(c.key) === null
);

const expiresAt = new Date(Date.now() + 30_000).toISOString();
const d = await make({ expiresAt });
await keys.validateApiKey(d.key);
const dEntry = [...store().entries.values()].find((entry) => entry.hash === derived(d.key));
check(
  "a key with an expiry is remembered no longer than to its expiry",
  dEntry !== undefined && dEntry.until <= Date.parse(expiresAt),
  dEntry ? `${dEntry.until - Date.parse(expiresAt)} ms` : "not remembered"
);
check(
  "expired: past its expiry the key is forgotten",
  lookup.rememberedApiKeyLookupHash(d.key, Date.parse(expiresAt)) === null &&
    lookup.rememberedApiKeyLookupHash(d.key) === null
);
const e = await make();
await keys.validateApiKey(e.key);
await keys.setApiKeyExpiry(e.id, new Date(Date.now() - 1000).toISOString());
check(
  "an expiry set in the past: the key is forgotten and refused",
  lookup.rememberedApiKeyLookupHash(e.key) === null && (await keys.validateApiKey(e.key)) === false
);

const f = await make();
await keys.validateApiKey(f.key);
check(
  "an entry counts no longer than the validation cache's minute",
  lookup.rememberedApiKeyLookupHash(f.key) !== null &&
    lookup.rememberedApiKeyLookupHash(f.key, Date.now() + lookup.API_KEY_REMEMBER_MS + 1) === null
);

// ── A change of API_KEY_SECRET ───────────────────────────────────────────────
const g = await make();
await keys.validateApiKey(g.key);
const gBefore = lookup.rememberedApiKeyLookupHash(g.key);
process.env.API_KEY_SECRET = "fake-check-secret-1111111111111111";
check(
  "another API_KEY_SECRET: the key is forgotten",
  gBefore !== null && lookup.rememberedApiKeyLookupHash(g.key) === null
);
lookup.rememberValidApiKey(g.key, gBefore ?? "", null);
check(
  "another API_KEY_SECRET: a hash under the old secret is not remembered",
  lookup.rememberedApiKeyLookupHash(g.key) === null
);
process.env.API_KEY_SECRET = SECRET;

// ── Bounded ──────────────────────────────────────────────────────────────────
{
  const prefix = lookup.currentApiKeyHashPrefix();
  const total = lookup.API_KEY_REMEMBER_MAX + 50;
  for (let i = 0; i < total; i++) {
    lookup.rememberValidApiKey(`sk-bound-${i}`, `${prefix}${String(i).padStart(64, "0")}`, null);
  }
  check(
    `at most ${lookup.API_KEY_REMEMBER_MAX} entries, the oldest go first`,
    size() === lookup.API_KEY_REMEMBER_MAX &&
      lookup.rememberedApiKeyLookupHash("sk-bound-0") === null &&
      lookup.rememberedApiKeyLookupHash(`sk-bound-${total - 1}`) !== null,
    `${size()} entries`
  );
  keys.clearApiKeyCaches();
  check("a cache clear forgets them all", size() === 0);
}

// ── The model list's key id is the tail of the lookup hash, remembered or not ─
{
  const h = await make();
  const before = fingerprintCatalogAuthKey(h.key);
  await keys.validateApiKey(h.key);
  const after = fingerprintCatalogAuthKey(h.key);
  check(
    "the model list's key id is the same before and after the key is remembered",
    before === after && after === derived(h.key).slice(-32) && /^[0-9a-f]{32}$/.test(after)
  );
}

process.stdout.write(failed ? `${failed} failed\n` : "all passed\n");
process.exit(failed ? 1 : 0);
