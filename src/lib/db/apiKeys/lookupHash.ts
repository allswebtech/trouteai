/**
 * db/apiKeys/lookupHash.ts — the value `api_keys.key_hash` holds for a raw gateway API key.
 *
 * Form: `h2.<kid>.<id>`, where `<id>` is `keyedId("api-key-lookup", rawKey)` under the install
 * key (derived from API_KEY_SECRET) and `<kid>` names that key, so a hash made under another
 * secret is recognised as not current. Without the install key nobody holding a copy of the
 * database can test a guessed key against it, which the bare SHA-256 of earlier versions
 * allowed.
 *
 * Rows of earlier versions (`key_hash` = SHA-256 hex of the key, or no hash) and rows hashed
 * under another API_KEY_SECRET are rehashed in place by `backfillApiKeySecretsAtRest` from the
 * raw or decrypted key, at first use of the api-keys module and again on a lookup miss.
 *
 * A request asks for the hash of the same key three or four times (the check, the policy, the
 * model list), and the keyed id behind it costs about 20 µs inside a busy server against a few
 * in a loop. So the hash of a key just found valid is remembered for as long as that check is
 * cached (see "Remembered hashes" below); every other key, and a key once forgotten, is hashed
 * again.
 */

import { hash, randomBytes } from "node:crypto";
import { keyedId } from "@trouteai/open-sse/utils/digests.ts";
import { getProcessStore } from "@/shared/utils/processSingleton";

const FORM = "h2";
const KID_LENGTH = 8;
const ID_LENGTH = 64;
/** Length of `h2.<kid>.`; the backfill's SQL compares this many leading characters. */
export const API_KEY_HASH_PREFIX_LENGTH = FORM.length + 1 + KID_LENGTH + 1;

let prefixCache: { secret: string; prefix: string } | null = null;

/** `h2.<kid>.` for the current API_KEY_SECRET; computed once per secret value. */
export function currentApiKeyHashPrefix(): string {
  const secret = process.env.API_KEY_SECRET?.trim() ?? "";
  const cached = prefixCache;
  if (cached && cached.secret === secret) return cached.prefix;
  const kid = keyedId("api-key-lookup-kid", "", { key: "install", length: KID_LENGTH });
  const prefix = `${FORM}.${kid}.`;
  prefixCache = { secret, prefix };
  return prefix;
}

/** The `key_hash` of a raw API key. Throws when API_KEY_SECRET is unset. */
export function apiKeyLookupHash(rawKey: string): string {
  return (
    rememberedApiKeyLookupHash(rawKey) ??
    `${currentApiKeyHashPrefix()}${keyedId("api-key-lookup", rawKey, { key: "install" })}`
  );
}

// ── Remembered hashes ──────────────────────────────────────────────────────
// Only for keys the database has just found valid (rememberValidApiKey, called by the check).
// The map is keyed by a SHA-256 of the key after random bytes made once per process, so it never
// holds the key or anything the key can be rebuilt from; its values are the hashes the database
// holds anyway. An entry counts for the validation cache's minute at most and never past its
// key's expiry, and not under another API_KEY_SECRET (the prefix); every write to a key forgets
// them all (forgetApiKeyLookupHashes: removal, switch-off, a change of its limits or expiry, a new
// secret value, a restore). At most REMEMBER_MAX entries; one copy per process, shared by every
// copy of this module.

/** The validation cache's TTL in apiKeys.ts: an entry counts no longer than that check. */
export const API_KEY_REMEMBER_MS = 60 * 1000;
export const API_KEY_REMEMBER_MAX = 1000;

interface RememberedHash {
  hash: string;
  until: number;
}

interface RememberedHashes {
  salt: string;
  entries: Map<string, RememberedHash>;
}

const remembered = (): RememberedHashes =>
  getProcessStore("apiKeyLookupHashes", () => ({
    salt: randomBytes(32).toString("hex"),
    entries: new Map<string, RememberedHash>(),
  }));

// A one-shot SHA-256 (a few µs) of high-entropy machine-made keys: only ever a map key in memory.
const entryKey = (store: RememberedHashes, rawKey: string) =>
  hash("sha256", store.salt + rawKey, "base64url");

/** The hash of a key found valid in the last minute, or null. Never derives one. */
export function rememberedApiKeyLookupHash(rawKey: string, now = Date.now()): string | null {
  const store = remembered();
  if (store.entries.size === 0 || typeof rawKey !== "string" || !rawKey) return null;
  const at = entryKey(store, rawKey);
  const entry = store.entries.get(at);
  if (!entry) return null;
  if (now >= entry.until || !isCurrentApiKeyHash(entry.hash)) {
    store.entries.delete(at);
    return null;
  }
  return entry.hash;
}

/** Remember the hash of a key the database just found valid, until its check or key expires. */
export function rememberValidApiKey(
  rawKey: string,
  lookupHash: string,
  expiresAtMs: number | null,
  now = Date.now()
): void {
  if (typeof rawKey !== "string" || !rawKey || !isCurrentApiKeyHash(lookupHash)) return;
  const until = Math.min(now + API_KEY_REMEMBER_MS, expiresAtMs ?? Infinity);
  if (until <= now) return;
  const store = remembered();
  const at = entryKey(store, rawKey);
  store.entries.delete(at);
  while (store.entries.size >= API_KEY_REMEMBER_MAX) {
    store.entries.delete(store.entries.keys().next().value as string);
  }
  store.entries.set(at, { hash: lookupHash, until });
}

/** Forget every remembered hash: called with every write to a key and on a restore. */
export function forgetApiKeyLookupHashes(): void {
  remembered().entries.clear();
}

/** True when a stored `key_hash` is in the current form under the current API_KEY_SECRET. */
export function isCurrentApiKeyHash(value: unknown): value is string {
  if (typeof value !== "string") return false;
  if (value.length !== API_KEY_HASH_PREFIX_LENGTH + ID_LENGTH) return false;
  return value.startsWith(currentApiKeyHashPrefix());
}
