import { CREDENTIAL_PATTERNS } from "@trouteai/open-sse/utils/credentialPatterns.ts";
import { getCachedSettings } from "@/lib/db/readCache";
import { BaseGuardrail, type GuardrailContext, type GuardrailResult } from "./base";

export { CREDENTIAL_PATTERNS };
export type { CredentialPattern } from "@trouteai/open-sse/utils/credentialPatterns.ts";

/**
 * CredentialMaskerGuardrail — redacts well-known API-key / secret-token patterns
 * from the upstream payload (message content, tool-call arguments, tool results)
 * AND the provider response, so secrets are not leaked to providers or clients.
 *
 * Opt-in: enabled when CREDENTIAL_REDACTION_ENABLED=true (mirrors PII_REDACTION_ENABLED).
 * Patterns are provider-specific + conservative to avoid false positives.
 * Future: per-pipeline / per-provider scoping via GuardrailContext.
 */

export interface CredentialRedactionResult {
  text: string;
  detections: Array<{ type: string; count: number }>;
  modified: boolean;
}

/** Credential redaction switch shared by the pre/post-call hooks and stored session turns. */
export async function isCredentialRedactionEnabled(): Promise<boolean> {
  if (process.env.CREDENTIAL_REDACTION_ENABLED === "true") return true;
  // Cached read: this runs on every request, so no database call per request.
  const settings = await getCachedSettings();
  return settings.credentialRedactionEnabled === true;
}

// Signed or encrypted fields and long base64 blobs must replay byte for byte. Only patterns with a
// long distinctive prefix may rewrite them: the short-prefix ones (hf_, r8_, sk-, gh*_, npm_, AIza)
// hit random base64url about once in 30 blobs of 8 KB and would break the signature.
const OPAQUE_PATTERN_NAMES = new Set([
  "private_key",
  "jwt",
  "aws_access_key",
  "anthropic",
  "anthropic_alt",
  "openai_proj",
  "stripe",
  "sendgrid",
  "slack",
  "connection_string",
]);
const OPAQUE_FIELD_KEYS = new Set([
  "signature",
  "thoughtSignature",
  "thought_signature",
  "encrypted_content",
  "reasoning_encrypted_content",
  "encrypted_index",
]);
const BASE64_BLOB = /^[A-Za-z0-9+/_-]{256,}={0,2}$/;

// \w of a regular expression: [A-Za-z0-9_]. A token segment adds "-".
function isWordCode(c: number): boolean {
  return (c >= 48 && c <= 57) || (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || c === 95;
}

function segmentEnd(text: string, i: number): number {
  while (i < text.length && (isWordCode(text.charCodeAt(i)) || text.charCodeAt(i) === 45)) i++;
  return i;
}

/** End of ".<segment>.<segment>" after a first segment that ends at `at`, or -1. */
function jwtTailEnd(text: string, at: number): number {
  if (text.charCodeAt(at) !== 46) return -1;
  const second = segmentEnd(text, at + 1);
  if (second - (at + 1) < 10 || text.charCodeAt(second) !== 46) return -1;
  const start = second + 1;
  // The last segment gives back characters until a word boundary (\b), as the expression does.
  for (let end = segmentEnd(text, start); end >= start + 10; end--) {
    if (isWordCode(text.charCodeAt(end - 1)) !== isWordCode(text.charCodeAt(end))) return end;
  }
  return -1;
}

/**
 * The matches of the jwt expression, in linear time. The expression scanned to the end of the
 * segment again from every "eyJ" inside one long run of segment characters.
 */
function findJwts(text: string): Array<[number, number]> {
  const spans: Array<[number, number]> = [];
  let from = 0;
  for (let p = text.indexOf("eyJ", from); p >= 0; p = text.indexOf("eyJ", from)) {
    if (p > 0 && isWordCode(text.charCodeAt(p - 1))) {
      from = p + 1;
      continue;
    }
    const first = segmentEnd(text, p + 3);
    const end = first - (p + 3) >= 10 ? jwtTailEnd(text, first) : -1;
    if (end < 0) {
      // A later "eyJ" in this run ends its first segment at the same place, so it fails too.
      from = first;
      continue;
    }
    spans.push([p, end]);
    from = end;
  }
  return spans;
}

const KEY_TYPES = ["RSA ", "EC ", "DSA ", "OPENSSH ", "PGP ", ""];

/** End of a key line that starts with `word` at `at` ("<word><type>PRIVATE KEY-----"), or -1. */
function keyLineEnd(text: string, at: number, word: string): number {
  const typeAt = at + word.length;
  for (const type of KEY_TYPES) {
    const rest = type + "PRIVATE KEY-----";
    if (text.startsWith(rest, typeAt)) return typeAt + rest.length;
  }
  return -1;
}

/**
 * The matches of the private_key expression (a BEGIN line up to the nearest END line), in linear
 * time. The expression scanned the rest of the text again from every BEGIN line with no END line.
 */
function findPrivateKeys(text: string): Array<[number, number]> {
  const begin = "-----BEGIN ";
  const close = "-----END ";
  const spans: Array<[number, number]> = [];
  let from = 0;
  for (let p = text.indexOf(begin, from); p >= 0; p = text.indexOf(begin, from)) {
    const body = keyLineEnd(text, p, begin);
    if (body < 0) {
      from = p + 1;
      continue;
    }
    let q = text.indexOf(close, body);
    let end = -1;
    while (q >= 0 && (end = keyLineEnd(text, q, close)) < 0) q = text.indexOf(close, q + 1);
    // No END line after this BEGIN line means none after a later one either.
    if (q < 0) break;
    spans.push([p, end]);
    from = end;
  }
  return spans;
}

/** Linear-time finders used in place of a pattern's expression (same matches, no quadratic scan). */
const LINEAR_FINDERS: Readonly<Record<string, (text: string) => Array<[number, number]>>> = {
  jwt: findJwts,
  private_key: findPrivateKeys,
};

export function redactCredentials(text: string, opaque = false): CredentialRedactionResult {
  if (typeof text !== "string" || !text) return { text, detections: [], modified: false };
  let result = text;
  const detections: Array<{ type: string; count: number }> = [];
  for (const p of CREDENTIAL_PATTERNS) {
    if (opaque && !OPAQUE_PATTERN_NAMES.has(p.name)) continue;
    const find = LINEAR_FINDERS[p.name];
    if (find) {
      const spans = find(result);
      if (spans.length > 0) {
        let next = "";
        let at = 0;
        for (const [start, end] of spans) {
          next += result.slice(at, start) + p.replacement;
          at = end;
        }
        result = next + result.slice(at);
        detections.push({ type: p.name, count: spans.length });
      }
      continue;
    }
    p.regex.lastIndex = 0;
    const matches = result.match(p.regex);
    if (matches && matches.length > 0) {
      result = result.replace(p.regex, p.replacement);
      detections.push({ type: p.name, count: matches.length });
    }
  }
  return { text: result, detections, modified: result !== text };
}

type JsonRecord = Record<string, unknown>;

function isSensitiveHeaderKey(key: string): boolean {
  return ["authorization", "x-api-key", "api-key", "apikey"].includes(key.toLowerCase());
}

function redactHeaderValue(value: string): string {
  const schemePrefix = value.match(/^(\s*(?:(?:Bearer|Basic|Token)\s+)?)/i)?.[1] || "";
  return schemePrefix + "[REDACTED:auth_header]";
}

/** Redact values without cloning unchanged branches or non-plain objects. */
function walkValue(
  value: unknown,
  detections: Array<{ type: string; count: number }>,
  seen = new WeakSet<object>(),
  opaque = false
): { modified: boolean; value: unknown } {
  if (typeof value === "string") {
    // Skip redaction for base64-encoded image data URLs — applying
    // credential regexes to binary transport data corrupts valid base64.
    if (isImageDataUrl(value)) return { modified: false, value };
    const r = redactCredentials(value, opaque || BASE64_BLOB.test(value));
    if (r.detections.length) detections.push(...r.detections);
    return { modified: r.modified, value: r.text };
  }
  if (Array.isArray(value)) {
    if (seen.has(value)) return { modified: false, value };
    seen.add(value);
    let next: unknown[] | null = null;
    for (let index = 0; index < value.length; index++) {
      const r = walkValue(value[index], detections, seen);
      if (r.modified && !next) next = value.slice(0, index);
      if (next) next[index] = r.value;
    }
    seen.delete(value);
    return { modified: next !== null, value: next ?? value };
  }
  if (value && typeof value === "object") {
    if (seen.has(value)) return { modified: false, value };
    const prototype = Object.getPrototypeOf(value);
    if (prototype !== null && prototype !== Object.prototype) return { modified: false, value };
    seen.add(value);
    const entries = Object.entries(value as JsonRecord);
    let next: JsonRecord | null = null;
    for (let index = 0; index < entries.length; index++) {
      const [key, entryValue] = entries[index];
      const structuredHeader = isSensitiveHeaderKey(key) && typeof entryValue === "string";
      const redactedHeader = structuredHeader ? redactHeaderValue(entryValue) : null;
      const r = structuredHeader
        ? { modified: redactedHeader !== entryValue, value: redactedHeader }
        : walkValue(entryValue, detections, seen, OPAQUE_FIELD_KEYS.has(key));
      if (structuredHeader && r.modified) detections.push({ type: "auth_header", count: 1 });
      if (r.modified && !next) {
        next = Object.create(prototype) as JsonRecord;
        for (let previous = 0; previous < index; previous++) {
          const [previousKey, previousValue] = entries[previous];
          next[previousKey] = previousValue;
        }
      }
      if (next) next[key] = r.value;
    }
    seen.delete(value);
    return { modified: next !== null, value: next ?? value };
  }
  return { modified: false, value };
}

/**
 * Check if a string is a base64-encoded image data URL that should not be
 * subject to text-pattern redaction.  Applying credential regexes to binary
 * transport data causes false-positive corruption of valid base64 content.
 */
function isImageDataUrl(value: string): boolean {
  // Match data URLs with image MIME types (data:image/png;base64,... etc.)
  return /^data:image\/[a-zA-Z0-9.+-]+;base64,/.test(value);
}

/** Walk request payloads without changing safe values. */
function redactPayload(
  payload: unknown,
  detections: Array<{ type: string; count: number }>
): { modified: boolean; payload: unknown } {
  const r = walkValue(payload, detections);
  return { modified: r.modified, payload: r.value };
}

/** Walk provider responses and redact credentials. */
function redactResponse(
  response: unknown,
  detections: Array<{ type: string; count: number }>
): { modified: boolean; response: unknown } {
  const r = walkValue(response, detections);
  return { modified: r.modified, response: r.value };
}
export class CredentialMaskerGuardrail extends BaseGuardrail {
  constructor(options: { enabled?: boolean; priority?: number } = {}) {
    // Below the PII masker (10): its broad phone/card rules rewrite the digit middle of a
    // token and leave the prefix and tail in clear. Above the media bridges (5-7).
    super("credential-masker", { enabled: options.enabled, priority: options.priority ?? 9 });
  }

  async preCall(
    payload: unknown,
    _context: GuardrailContext
  ): Promise<GuardrailResult<unknown> | void> {
    if (!(await isCredentialRedactionEnabled())) return { block: false };
    const detections: Array<{ type: string; count: number }> = [];
    const { modified, payload: next } = redactPayload(payload, detections);
    if (!modified) return { block: false };
    return {
      block: false,
      modifiedPayload: next,
      meta: { credentialsRedacted: detections, count: detections.reduce((n, d) => n + d.count, 0) },
    };
  }

  async postCall(
    response: unknown,
    _context: GuardrailContext
  ): Promise<GuardrailResult<unknown> | void> {
    if (!(await isCredentialRedactionEnabled())) return { block: false };
    const detections: Array<{ type: string; count: number }> = [];
    const { modified, response: next } = redactResponse(response, detections);
    if (!modified) return { block: false };
    return {
      block: false,
      modifiedResponse: next,
      meta: { credentialsRedacted: detections, count: detections.reduce((n, d) => n + d.count, 0) },
    };
  }
}
