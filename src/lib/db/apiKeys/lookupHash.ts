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
 */

import { keyedId } from "@trouteai/open-sse/utils/digests.ts";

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
  return `${currentApiKeyHashPrefix()}${keyedId("api-key-lookup", rawKey, { key: "install" })}`;
}

/** True when a stored `key_hash` is in the current form under the current API_KEY_SECRET. */
export function isCurrentApiKeyHash(value: unknown): value is string {
  if (typeof value !== "string") return false;
  if (value.length !== API_KEY_HASH_PREFIX_LENGTH + ID_LENGTH) return false;
  return value.startsWith(currentApiKeyHashPrefix());
}
