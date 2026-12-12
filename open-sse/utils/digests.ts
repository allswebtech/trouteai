import { hash, hkdfSync, randomBytes } from "node:crypto";
import { getProcessStore } from "@/shared/utils/processSingleton";

/**
 * The two ways to turn a value into a fixed-size id or digest.
 *
 * `keyedId` is for any input that carries a secret: an API key, an OAuth, session or
 * refresh token, a cookie, a proxy node's password, or a tuple that holds one. It is
 * HKDF-SHA-256 (RFC 5869): the input is the keying material, the salt is a secret key
 * chosen by scope, and the purpose is the HKDF info, so two purposes never share an id.
 * Without that key nobody can test a guessed input against an id, which a bare SHA-256
 * of the same input allows. A slow password hash buys nothing here: gateway secrets are
 * machine-made with 128 bits or more, and a person's password inside a proxy node is
 * never checked through such an id (the node's own config carries it).
 *
 * `contentDigest` is for content that carries no secret: a request body, a prompt
 * prefix, tool names, ids. It is SHA-256 through the one-shot `crypto.hash`, byte for
 * byte what `createHash("sha256")` gives, so digests stored by earlier versions keep
 * matching. Never give it a secret; that is what `keyedId` is for.
 */

/**
 * Where the key of a `keyedId` comes from.
 * - "process": 32 random bytes made once per process and shared by every copy of this
 *   module in it. Ids live as long as the process: in-memory maps, caches, admission lanes.
 * - "install": derived from this install's API_KEY_SECRET, which the server creates and
 *   persists at its first start. Ids stay the same across restarts: values written to disk
 *   or the database, and ids sent out that must stay stable. Throws when the secret is unset.
 * - a string or bytes: a secret the caller holds (a destination's salt, for example).
 */
export type KeyedIdKey = "process" | "install" | string | Uint8Array;

export interface KeyedIdOptions {
  /** Default "process". */
  key?: KeyedIdKey;
  /** Hex characters kept, 8 to 64. Default 64. */
  length?: number;
}

/** A text, or a list of parts encoded as a JSON array so the boundaries stay unambiguous. */
export type KeyedIdInput = string | readonly (string | number | boolean | null)[];

export type ContentDigestEncoding = "hex" | "base64url";

const ID_BYTES = 32;
const HEX_LENGTH = ID_BYTES * 2;
const MIN_HEX_LENGTH = 8;
const INFO_PREFIX = "trouteai:keyed-id:v1:";
const INSTALL_KEY_INFO = "trouteai:keyed-id:install-key:v1";
const PURPOSE_PATTERN = /^[a-z0-9][a-z0-9.:/-]{0,99}$/;

let installKeyCache: { secret: string; key: Buffer } | null = null;

function processKey(): Buffer {
  return getProcessStore("keyedIdProcessKey", () => randomBytes(ID_BYTES));
}

function installKey(): Buffer {
  const secret = process.env.API_KEY_SECRET?.trim() ?? "";
  if (!secret) {
    throw new Error(
      "keyedId: the install key needs API_KEY_SECRET, which the server sets at its first start"
    );
  }
  const cached = installKeyCache;
  if (cached && cached.secret === secret) return cached.key;
  // A key of its own, so no id can equal a value made from API_KEY_SECRET for another use.
  const key = Buffer.from(hkdfSync("sha256", secret, "", INSTALL_KEY_INFO, ID_BYTES));
  installKeyCache = { secret, key };
  return key;
}

function resolveKey(key: KeyedIdKey): Buffer {
  if (key === "process") return processKey();
  if (key === "install") return installKey();
  if (typeof key === "string" || key instanceof Uint8Array) {
    if (key.length === 0) throw new RangeError("keyedId: a caller key must not be empty");
    return typeof key === "string" ? Buffer.from(key, "utf8") : Buffer.from(key);
  }
  throw new TypeError('keyedId: key must be "process", "install", a string or bytes');
}

function encodeInput(input: KeyedIdInput): { kind: "text" | "list"; material: string } {
  if (typeof input === "string") return { kind: "text", material: input };
  if (!Array.isArray(input)) {
    throw new TypeError("keyedId: input must be a string or a list of parts");
  }
  for (const part of input) {
    const ok =
      part === null ||
      typeof part === "string" ||
      typeof part === "boolean" ||
      (typeof part === "number" && Number.isFinite(part));
    if (!ok) {
      throw new TypeError("keyedId: a part must be a string, a finite number, a boolean or null");
    }
  }
  return { kind: "list", material: JSON.stringify(input) };
}

/** The 32 bytes behind `keyedId`, for callers that shape them (a UUID, for example). */
export function keyedIdBytes(
  purpose: string,
  input: KeyedIdInput,
  options: Pick<KeyedIdOptions, "key"> = {}
): Buffer {
  if (typeof purpose !== "string" || !PURPOSE_PATTERN.test(purpose)) {
    throw new RangeError(
      "keyedId: purpose must be a short lower-case label such as api-key-lookup"
    );
  }
  const { kind, material } = encodeInput(input);
  const salt = resolveKey(options.key ?? "process");
  return Buffer.from(
    hkdfSync("sha256", material, salt, `${INFO_PREFIX}${purpose}:${kind}`, ID_BYTES)
  );
}

/** Keyed id of an input that carries a secret, as lower-case hex (see the module note). */
export function keyedId(
  purpose: string,
  input: KeyedIdInput,
  options: KeyedIdOptions = {}
): string {
  const length = options.length ?? HEX_LENGTH;
  if (!Number.isInteger(length) || length < MIN_HEX_LENGTH || length > HEX_LENGTH) {
    throw new RangeError(
      `keyedId: length must be an integer between ${MIN_HEX_LENGTH} and ${HEX_LENGTH}`
    );
  }
  const hex = keyedIdBytes(purpose, input, options).toString("hex");
  return length === HEX_LENGTH ? hex : hex.slice(0, length);
}

/** SHA-256 of content with no secret in it; the same value as createHash("sha256"). */
export function contentDigest(
  data: string | Uint8Array,
  encoding: ContentDigestEncoding = "hex"
): string {
  return hash("sha256", data, encoding);
}

/** The 32 bytes of `contentDigest`. */
export function contentDigestBytes(data: string | Uint8Array): Buffer {
  return Buffer.from(hash("sha256", data, "hex"), "hex");
}
