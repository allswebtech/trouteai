import { keyedId } from "@trouteai/open-sse/utils/digests.ts";

const POOL_REF_PREFIX = "qpr_";
const POOL_REF_LENGTH = 32;

/**
 * Opaque, per-key reference to a quota pool.
 *
 * "qpr_" + the first 32 hex chars (128 bits) of keyedId("self-pool-ref", [apiKeyId, poolId])
 * under the server secret (HKDF-SHA-256). The list encoding keeps the boundary between the two
 * ids unambiguous whatever characters they contain. The ref is bound to
 * the key (the ref given to key A does not resolve for key B) and cannot be computed or confirmed
 * without the server secret. Throws on an empty secret.
 */
export function buildPoolRef(apiKeyId: string, poolId: string, secret: string): string {
  if (!secret) {
    throw new Error("buildPoolRef requires a non-empty secret");
  }
  const digest = keyedId("self-pool-ref", [apiKeyId, poolId], {
    key: secret,
    length: POOL_REF_LENGTH,
  });
  return `${POOL_REF_PREFIX}${digest}`;
}
