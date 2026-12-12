/**
 * db/apiKeys/secretAtRest.ts — how the gateway API key secret is stored.
 *
 * `api_keys.key` holds the client-facing `sk-…` secret through the same `enc:v1:` envelope
 * provider credentials use (`encryptConnectionFields`). The column is reversible ON PURPOSE:
 * the admin reveal route (`/api/keys/[id]/reveal`) and the operator-only settings export
 * (`getApiKeys`) must hand the raw key back so copies and backups round-trip. Authentication
 * never reads it — the hot path resolves the caller by `key_hash` (a keyed id, see
 * `lookupHash.ts`) and never decrypts. `key_prefix` is the only plaintext fragment kept for
 * display.
 *
 * With STORAGE_ENCRYPTION_KEY unset the column stays plaintext (passthrough), exactly like the
 * provider credentials; the hash-only lookup applies either way.
 */

import { decrypt, encrypt, isEncryptionEnabled, looksEncrypted } from "../encryption";
import {
  API_KEY_HASH_PREFIX_LENGTH,
  apiKeyLookupHash,
  currentApiKeyHashPrefix,
  isCurrentApiKeyHash,
} from "./lookupHash";

interface SecretAtRestDb {
  prepare: (sql: string) => {
    all: (...params: unknown[]) => unknown[];
    run: (...params: unknown[]) => unknown;
  };
}

export interface LegacyApiKeyRow {
  id?: unknown;
  key?: unknown;
  key_hash?: unknown;
  key_prefix?: unknown;
}

/**
 * Rows older writers left behind: no hash yet, a hash not in the current form (a SHA-256 of
 * earlier versions, or one made under another API_KEY_SECRET; the bound parameter is the current
 * prefix), or (with encryption on) a plaintext secret.
 */
const LEGACY_ROWS_SQL =
  "SELECT id, key, key_hash, key_prefix FROM api_keys WHERE key_hash IS NULL OR key_hash = ''" +
  ` OR substr(key_hash, 1, ${API_KEY_HASH_PREFIX_LENGTH}) <> ?`;
const LEGACY_PLAINTEXT_ROWS_SQL = `${LEGACY_ROWS_SQL} OR substr(key, 1, 7) <> 'enc:v1:'`;
const UPDATE_SECRET_SQL = "UPDATE api_keys SET key = ?, key_hash = ?, key_prefix = ? WHERE id = ?";

function hasText(value: unknown): value is string {
  return typeof value === "string" && value.trim() !== "";
}

/**
 * The value a scrubbed database copy puts in a system key's `key` column (`backup.ts`). Its row
 * keeps the original `key_hash`, which is what makes the marker useless as a credential, so the
 * backfill never derives a hash from it.
 */
const SCRUBBED_SYSTEM_KEY_PREFIX = "scrubbed-system-key:";

/**
 * Value to write into `api_keys.key` for a raw secret.
 *
 * With encryption enabled this fails closed: `encrypt()` itself falls back to the plaintext
 * input when the key is missing or the cipher throws, so `encrypt()` returning a value is not
 * proof that it is encrypted. Writing the plaintext secret into `api_keys.key` would silently
 * downgrade a deployment that configured `STORAGE_ENCRYPTION_KEY`; abort the write instead.
 * With encryption disabled the documented plaintext passthrough is unchanged.
 *
 * `encryptValue` is injectable so the fail-closed branch can be tested without breaking the
 * real cipher or the process-wide key cache.
 */
export function encryptApiKeySecret(
  rawKey: string,
  encryptValue: (value: string) => string | null | undefined = encrypt
): string {
  if (!isEncryptionEnabled()) return rawKey;
  if (!rawKey) return rawKey;

  const stored = encryptValue(rawKey);
  if (typeof stored !== "string" || !looksEncrypted(stored)) {
    throw new Error(
      "Refusing to store an API key in plaintext: encryption is enabled but the value was " +
        "not encrypted. Check STORAGE_ENCRYPTION_KEY and retry."
    );
  }
  return stored;
}

/**
 * Raw secret for a stored `api_keys.key` value. Plaintext (legacy or passthrough) comes back
 * unchanged; an envelope that cannot be decrypted (changed STORAGE_ENCRYPTION_KEY) yields null,
 * so callers treat the secret as absent instead of handing out the ciphertext.
 */
export function decryptApiKeySecret(stored: unknown): unknown {
  if (!looksEncrypted(stored)) return stored;
  return decrypt(stored as string) ?? null;
}

export interface LegacyApiKeyUpdate {
  key: string;
  keyHash: string;
  keyPrefix: string;
  /** True when `key` carries an `enc:v1:` envelope (pre-existing or written by this pass). */
  encrypted: boolean;
}

/**
 * Compute the hash/prefix (and, when possible, the envelope) for one legacy row.
 *
 * Authentication matches `key_hash`, so a row without a hash in the current form is unusable;
 * the hash is (re)computed from the raw or decrypted key. If encryption is
 * enabled but the secret cannot be encrypted, keep the row's existing value and still write the
 * hash/prefix: this never writes a NEW plaintext secret, and it keeps an already-plaintext legacy
 * key authenticating while the operator fixes `STORAGE_ENCRYPTION_KEY`. New/updated keys still go
 * through the fail-closed `encryptApiKeySecret()`.
 *
 * `encryptSecret` is injectable so the "encryption unavailable" branch has a unit test.
 */
export function buildLegacyApiKeyUpdate(
  row: LegacyApiKeyRow,
  encryptAtRest: boolean,
  encryptSecret: (rawKey: string) => string = encryptApiKeySecret
): LegacyApiKeyUpdate | null {
  if (!hasText(row.key)) return null;
  const rawKey = decryptApiKeySecret(row.key);
  if (!hasText(rawKey)) return null; // undecryptable envelope: leave the row alone
  if (rawKey.startsWith(SCRUBBED_SYSTEM_KEY_PREFIX)) return null; // keep its unusable hash

  let key: string = row.key;
  let encrypted = looksEncrypted(row.key);
  if (encryptAtRest && !encrypted) {
    try {
      const candidate = encryptSecret(rawKey);
      if (looksEncrypted(candidate)) {
        key = candidate;
        encrypted = true;
      }
    } catch {
      // Keep the existing (already plaintext) value; the hash below still makes it usable.
    }
  }

  return {
    key,
    keyHash: isCurrentApiKeyHash(row.key_hash) ? row.key_hash : apiKeyLookupHash(rawKey),
    keyPrefix: hasText(row.key_prefix) ? row.key_prefix : rawKey.slice(0, 12),
    encrypted,
  };
}

/**
 * Rows this process found it cannot rewrite (an envelope it cannot decrypt, a scrubbed system
 * key), by id and stored value under one hash prefix, so a lookup miss does not try them again.
 * A changed row, a restart (a restored STORAGE_ENCRYPTION_KEY) or another API_KEY_SECRET tries
 * them again.
 */
let leftAlone: { prefix: string; rows: Map<unknown, unknown> } | null = null;

/**
 * Idempotent in-place pass over legacy rows: computes a missing or not current `key_hash` (so
 * a row of an earlier version, whose key is plaintext there, authenticates at its first use) and
 * a missing `key_prefix` from the plaintext and, when encryption is on, moves the plaintext
 * secret into the envelope
 * (`looksEncrypted` guard — never double-encrypts). Runs at first use of the api-keys module
 * and again when a hash lookup misses, so a row an older writer or a restore added after
 * module init still authenticates. Returns how many rows it rewrote. No numbered migration:
 * same lazy, in-module style as `ensureApiKeyFallbackColumns`.
 */
export function backfillApiKeySecretsAtRest(db: SecretAtRestDb): number {
  const encryptAtRest = isEncryptionEnabled();
  const prefix = currentApiKeyHashPrefix();
  if (leftAlone?.prefix !== prefix) leftAlone = { prefix, rows: new Map() };
  const skipped = leftAlone.rows;
  const rows = (
    db
      .prepare(encryptAtRest ? LEGACY_PLAINTEXT_ROWS_SQL : LEGACY_ROWS_SQL)
      .all(prefix) as LegacyApiKeyRow[]
  ).filter((row) => !(skipped.has(row.id) && skipped.get(row.id) === row.key));
  if (rows.length === 0) return 0;

  const update = db.prepare(UPDATE_SECRET_SQL);
  let rewritten = 0;
  let unsecured = 0;
  for (const row of rows) {
    try {
      const next = buildLegacyApiKeyUpdate(row, encryptAtRest);
      if (!next) {
        skipped.set(row.id, row.key);
        continue;
      }
      if (encryptAtRest && !next.encrypted) unsecured++;
      update.run(next.key, next.keyHash, next.keyPrefix, row.id);
      rewritten++;
    } catch (error) {
      // Leave the row untouched on a DB write failure; never retry with a plaintext secret.
      const message = error instanceof Error ? error.message : String(error);
      console.warn(`[DB] Could not secure api_keys row ${String(row.id)}: ${message}`);
    }
  }
  if (unsecured > 0) {
    console.warn(
      `[DB] ${unsecured} legacy api_keys row(s) could not be encrypted at rest; they stay ` +
        `usable by their hash. Check STORAGE_ENCRYPTION_KEY.`
    );
  }
  return rewritten;
}
