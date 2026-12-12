/**
 * Output PII Sanitization — L-3
 *
 * Scans LLM response text for PII patterns and optionally redacts them.
 * This is the OUTPUT-side counterpart to the input sanitizer.
 * Configurable via environment variables:
 *
 *   PII_RESPONSE_SANITIZATION=true|false  (default: false)
 *   PII_RESPONSE_SANITIZATION_MODE=redact|warn|block  (default: redact)
 *
 * @module lib/piiSanitizer
 */

// ── Configuration ──

import { isFeatureFlagEnabled, resolveFeatureFlag } from "@/shared/utils/featureFlags";
import { getPiiRuleConfig, type PiiRuleConfig } from "@/lib/pii/piiRuleConfig";
import { recordPiiDetections } from "@/lib/pii/piiDetectionStats";
import { buildGdprPopiaRules, precedingContext } from "@/shared/utils/piiPatterns";
import type { CompiledPiiRule } from "@/shared/utils/piiCustomPatterns";
import {
  isCollectingPiiBatch,
  nextPatternSpan,
  notePiiBatchText,
  piiPatternSpans,
  runPiiPatternBatch,
  type PatternSpans,
} from "@/shared/utils/piiPatternBudget";

const isEnabled = () => isFeatureFlagEnabled("PII_RESPONSE_SANITIZATION");

/** Whether response PII sanitization is switched on (DB override > env > default). */
export function isPiiSanitizationEnabled(): boolean {
  return isEnabled();
}
const VALID_MODES = ["redact", "warn", "block", "off"] as const;
type PiiMode = (typeof VALID_MODES)[number];

const getMode = (): PiiMode => {
  const value = resolveFeatureFlag("PII_RESPONSE_SANITIZATION_MODE");
  if (value === "" || value === undefined || value === null) return "redact";
  if (String(value) === "false") return "off";
  if ((VALID_MODES as readonly any[]).includes(value)) return value as PiiMode;
  console.error(`[PII] Invalid PII_RESPONSE_SANITIZATION_MODE: "${value}", defaulting to "redact"`);
  return "redact";
};

/** Current response-sanitization mode (redact | warn | block | off). */
export function getPiiResponseMode(): PiiMode {
  return getMode();
}

// ── PII Patterns ──

interface PIIPattern {
  name: string;
  regex: RegExp;
  replacement: string;
  severity: "high" | "medium" | "low";
  /** When present, a regex match is redacted only if this accepts it (checksum / structure / context). */
  validate?: (match: string, context: string) => boolean;
  // A linear-time search used instead of regex.exec, with the same matches.
  find?: (text: string, from: number) => { index: number; end: number } | null;
}

function isAsciiLetter(code: number): boolean {
  return (code >= 65 && code <= 90) || (code >= 97 && code <= 122);
}

function isAsciiAlnum(code: number): boolean {
  return isAsciiLetter(code) || (code >= 48 && code <= 57);
}

// [A-Za-z0-9._%+-]
function isEmailLocalCode(code: number): boolean {
  return (
    isAsciiAlnum(code) || code === 46 || code === 95 || code === 37 || code === 43 || code === 45
  );
}

// [A-Za-z0-9.-]
function isEmailDomainCode(code: number): boolean {
  return isAsciiAlnum(code) || code === 46 || code === 45;
}

// Where the domain that starts at `from` ends, as `[A-Za-z0-9.-]+\.[A-Za-z]{2,}(?=$|[^A-Za-z0-9])`
// takes it: the last "." of the run of domain characters that two or more letters follow, with
// no letter or digit after them. -1 when there is none.
function emailDomainEnd(text: string, from: number): number {
  let runEnd = from;
  while (runEnd < text.length && isEmailDomainCode(text.charCodeAt(runEnd))) runEnd++;
  for (let dot = runEnd - 1; dot > from; dot--) {
    if (text.charCodeAt(dot) !== 46) continue;
    let end = dot + 1;
    while (end < runEnd && isAsciiLetter(text.charCodeAt(end))) end++;
    if (end - dot > 2 && (end === text.length || !isAsciiAlnum(text.charCodeAt(end)))) return end;
  }
  return -1;
}

// The next match of the e-mail pattern at or after `from`, the one its global search finds. The
// search tried every start in a long run such as "a.a.a…" and read the run to its end each time,
// which took quadratic time; here every "@" and every character around it is read about once.
function findEmail(text: string, from: number): { index: number; end: number } | null {
  for (let at = text.indexOf("@", from); at !== -1; at = text.indexOf("@", at + 1)) {
    // The local part is the run of its characters right before the "@" (from `from` on), and it
    // starts at the first place that does not follow a letter or digit.
    let start = at;
    while (start > from && isEmailLocalCode(text.charCodeAt(start - 1))) start--;
    while (start < at && start > 0 && isAsciiAlnum(text.charCodeAt(start - 1))) start++;
    if (start === at) continue;
    const end = emailDomainEnd(text, at + 1);
    if (end !== -1) return { index: start, end };
  }
  return null;
}

const PII_PATTERNS: PIIPattern[] = [
  {
    name: "email",
    regex: /(?<=^|[^A-Za-z0-9])[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}(?=$|[^A-Za-z0-9])/g,
    replacement: "[EMAIL_REDACTED]",
    severity: "medium",
    find: findEmail,
  },
  {
    name: "ssn",
    regex: /(?<=^|[^A-Za-z0-9])\d{3}-\d{2}-\d{4}(?=$|[^A-Za-z0-9])/g,
    replacement: "[SSN_REDACTED]",
    severity: "high",
  },
  {
    name: "credit_card",
    regex:
      /(?<=^|[^A-Za-z0-9])(?:\d{4}[-\s]?\d{4}[-\s]?\d{4}[-\s]?\d{4}|\d{4}[-\s]?\d{6}[-\s]?\d{4,5})(?=$|[^A-Za-z0-9])/g,
    replacement: "[CC_REDACTED]",
    severity: "high",
  },
  // GDPR (EU) and POPIA (ZA) identifiers, shared with the request-side sanitizer
  // (src/shared/utils/piiPatterns.ts). Every match goes through its validator, and the
  // group sits ahead of the generic phone patterns so a validated ID keeps its own label.
  ...buildGdprPopiaRules(),
  {
    name: "phone_us",
    regex:
      /(?<=^|[^A-Za-z0-9])(?:\+?1[-.\s]?)?\(?\d{3}\)?[-.\s]?\d{3}[-.\s]?\d{4}(?=$|[^A-Za-z0-9])/g,
    replacement: "[PHONE_REDACTED]",
    severity: "medium",
  },
  {
    name: "phone_br",
    regex:
      /(?<=^|[^A-Za-z0-9])(?:\+?55[-.\s]?)?\(?\d{2}\)?[-.\s]?(?:9\d{4}|[2-5]\d{3})[-.\s]?\d{4}(?=$|[^A-Za-z0-9])/g,
    replacement: "[PHONE_REDACTED]",
    severity: "medium",
  },
  {
    name: "cpf",
    regex: /(?<=^|[^A-Za-z0-9])\d{3}\.?\d{3}\.?\d{3}-?\d{2}(?=$|[^A-Za-z0-9])/g,
    replacement: "[CPF_REDACTED]",
    severity: "high",
  },
  {
    name: "cnpj",
    regex: /(?<=^|[^A-Za-z0-9])\d{2}\.?\d{3}\.?\d{3}\/?\d{4}-?\d{2}(?=$|[^A-Za-z0-9])/g,
    replacement: "[CNPJ_REDACTED]",
    severity: "high",
  },
  {
    name: "ip_address",
    regex: /(?<=^|[^A-Za-z0-9])(?:\d{1,3}\.){3}\d{1,3}(?=$|[^A-Za-z0-9])/g,
    replacement: "[IP_REDACTED]",
    severity: "low",
  },
  {
    name: "ipv6_address",
    // The bare `::` alternative is deliberately absent. `::` on its own is the
    // IPv6 unspecified address — never a usable host address — while a double
    // colon is load-bearing syntax in Python (`s[::-1]`), Rust (`::std`), C++
    // (`std::`), Haskell (`x :: Int`), Elixir, Scala and Markdown (`:::note`).
    // Matching it rewrote generated code to `[IP_REDACTED]`, and the result is
    // usually still syntactically valid (a function definition that is never
    // called), so downstream execution gates reported success on broken code.
    // The lookbehind admits a preceding `[` only when that bracket is itself
    // preceded by a non-alphanumeric character, so a URL literal
    // (`http://[::1]:8080/`) is still matched while a subscript (`s[::1]`) is
    // not. Every `::`-bearing IPv6 form is still caught: `::1`, `fe80::1`,
    // `::ffff:0:0`, `[::1]`.
    regex:
      /(?<=^|[^A-Za-z0-9:\[]|[^A-Za-z0-9]\[)(?:[0-9a-fA-F]{1,4}(?::[0-9a-fA-F]{1,4}){7}|(?:[0-9a-fA-F]{1,4}:){1,7}:|::(?:[0-9a-fA-F]{1,4}:){0,6}[0-9a-fA-F]{1,4}|[0-9a-fA-F]{1,4}::(?:[0-9a-fA-F]{1,4}:){0,5}[0-9a-fA-F]{1,4}|(?:[0-9a-fA-F]{1,4}:){2}:(?:[0-9a-fA-F]{1,4}:){0,4}[0-9a-fA-F]{1,4}|(?:[0-9a-fA-F]{1,4}:){3}:(?:[0-9a-fA-F]{1,4}:){0,3}[0-9a-fA-F]{1,4}|(?:[0-9a-fA-F]{1,4}:){4}:(?:[0-9a-fA-F]{1,4}:){0,2}[0-9a-fA-F]{1,4}|(?:[0-9a-fA-F]{1,4}:){5}:(?:[0-9a-fA-F]{1,4}:){0,1}[0-9a-fA-F]{1,4}|(?:[0-9a-fA-F]{1,4}:){6}:[0-9a-fA-F]{1,4})(?=$|[^A-Za-z0-9])(?!:[0-9a-fA-F:])/g,
    replacement: "[IP_REDACTED]",
    severity: "low",
  },
  {
    name: "aws_key",
    regex: /(?<=^|[^A-Za-z0-9])AKIA[0-9A-Z]{16}(?=$|[^A-Za-z0-9])/g,
    replacement: "[AWS_KEY_REDACTED]",
    severity: "high",
  },
  {
    name: "api_key_generic",
    regex: /(?<=^|[^A-Za-z0-9])(?:sk|pk|api|key|token)[_-][a-zA-Z0-9]{20,}(?=$|[^A-Za-z0-9])/gi,
    replacement: "[API_KEY_REDACTED]",
    severity: "high",
  },
];

// regex.exec of a pattern, or its linear-time search where it has one: the same match, and the
// same lastIndex after it.
function execPattern(pattern: PIIPattern, text: string): { index: number; 0: string } | null {
  if (!pattern.find) return pattern.regex.exec(text);
  const found = pattern.find(text, pattern.regex.lastIndex);
  pattern.regex.lastIndex = found ? found.end : 0;
  return found ? { index: found.index, 0: text.slice(found.index, found.end) } : null;
}

/** Built-in patterns the operator kept enabled, followed by their gate-checked custom rules. */
function resolveActivePatterns(rules: PiiRuleConfig): PIIPattern[] {
  const builtins = rules.enabledTypes
    ? PII_PATTERNS.filter((pattern) => rules.enabledTypes!.has(pattern.name))
    : PII_PATTERNS;
  if (rules.customRules.length === 0) return builtins;
  return [...builtins, ...customPatterns(rules.customRules)];
}

// The owner's patterns as the loop in sanitizePII runs them, made once per compiled set: the
// first of them to meet a text runs all of them on it in one bounded call (piiPatternSpans), and
// each pattern's `find` hands its own matches to the loop in order.
const customPatternsByRules = new WeakMap<readonly CompiledPiiRule[], PIIPattern[]>();

function customPatterns(customRules: readonly CompiledPiiRule[]): PIIPattern[] {
  let patterns = customPatternsByRules.get(customRules);
  if (!patterns) {
    let scanned: { text: string; spans: PatternSpans[]; open: number } | null = null;
    patterns = customRules.map((rule, i) => ({
      ...rule,
      severity: "high" as const,
      find: (text: string, from: number) => {
        if (scanned?.text !== text) {
          scanned = { text, spans: piiPatternSpans(customRules, text), open: customRules.length };
        }
        const next = nextPatternSpan(scanned.spans[i], from);
        // every pattern is done with this text: do not hold on to it
        if (!next && --scanned.open === 0) scanned = null;
        return next;
      },
    }));
    customPatternsByRules.set(customRules, patterns);
  }
  return patterns;
}

/** Whether the owner's own patterns run on answers now: some are saved and not switched off. */
export function hasLivePiiOwnerPatterns(): boolean {
  return getPiiRuleConfig().customRules.some((rule) => !rule.off);
}

// The characters sanitizePII leaves out of the text it scans (IGNORED_CHARS below).
const IGNORED_CHARS_RE = /[\u200B-\u200F\uFEFF\u2060\u00AD\u202A-\u202E\u2066-\u2069]/g;

/**
 * Run a walk that calls sanitizePII on many strings with the owner's patterns grouped: one
 * bounded run per pattern for the whole walk instead of one per string (piiPatternBudget.ts).
 */
export function withPiiPatternBatch<T>(walk: () => T): T {
  return runPiiPatternBatch(getPiiRuleConfig().customRules, walk);
}

// ── Public API ──

export interface SanitizePiiOptions {
  /** Override the stored per-type selection / custom rules (defaults to the DB settings). */
  rules?: PiiRuleConfig;
  /** Count the detections in the dashboard stats (response masking paths only). */
  recordStats?: boolean;
}

export interface SanitizeResult {
  text: string;
  detections: Array<{
    pattern: string;
    count: number;
    severity: string;
  }>;
  redacted: boolean;
  endMatchIndex?: number;
}

/**
 * Scan and optionally redact PII from LLM response text.
 */
export function sanitizePII(
  text: string,
  isStreaming = false,
  options: SanitizePiiOptions = {}
): SanitizeResult {
  if (isCollectingPiiBatch()) {
    // The first run of a batched walk only notes the text the owner's patterns will scan.
    if (text && typeof text === "string") {
      notePiiBatchText(options.rules?.customRules, text.replace(IGNORED_CHARS_RE, ""));
    }
    return { text, detections: [], redacted: false };
  }
  if (!isEnabled() || !text || typeof text !== "string") {
    return { text, detections: [], redacted: false };
  }

  const mode = getMode();
  const activePatterns = resolveActivePatterns(options.rules ?? getPiiRuleConfig());
  const detections: SanitizeResult["detections"] = [];

  // Build a map of clean character index to original character index.
  // Ignore zero-width and invisible formatting characters to prevent obfuscation bypasses.
  const IGNORED_CHARS = new Set([
    "\u200B", // Zero Width Space
    "\u200C", // Zero Width Non-Joiner
    "\u200D", // Zero Width Joiner
    "\u200E", // Left-to-Right Mark
    "\u200F", // Right-to-Left Mark
    "\uFEFF", // Byte Order Mark
    "\u2060", // Word Joiner
    "\u00AD", // Soft Hyphen
    // Bidirectional formatting controls
    "\u202A",
    "\u202B",
    "\u202C",
    "\u202D",
    "\u202E",
    "\u2066",
    "\u2067",
    "\u2068",
    "\u2069",
  ]);
  const cleanToOrig: number[] = [];
  let cleanText = "";
  for (let i = 0; i < text.length; i++) {
    const char = text[i];
    if (IGNORED_CHARS.has(char)) {
      // Obfuscator / joiner, ignore in clean text
    } else {
      cleanToOrig.push(i);
      cleanText += char;
    }
  }
  cleanToOrig.push(text.length);

  interface RedactRange {
    start: number;
    end: number;
    replacement: string;
    pattern: string;
  }
  const ranges: RedactRange[] = [];
  let endMatchIndex: number | undefined = undefined;

  for (const pattern of activePatterns) {
    pattern.regex.lastIndex = 0;
    let match;
    while ((match = execPattern(pattern, cleanText)) !== null) {
      if (match[0].length === 0) {
        // Defense in depth: custom rules that match "" are refused at save time.
        pattern.regex.lastIndex++;
        continue;
      }
      const cleanStart = match.index;
      const cleanEnd = cleanStart + match[0].length;
      const start = cleanToOrig[cleanStart];
      const end = cleanToOrig[cleanEnd];

      if (
        pattern.validate &&
        !pattern.validate(match[0], precedingContext(cleanText, cleanStart))
      ) {
        continue;
      }

      // Perform checksum validation to minimize false positives
      if (pattern.name === "credit_card" && !isValidLuhn(match[0].replace(/[-\s]/g, ""))) {
        continue;
      }
      if (pattern.name === "cpf" && !isValidCPF(match[0])) {
        continue;
      }
      if (pattern.name === "cnpj" && !isValidCNPJ(match[0])) {
        continue;
      }

      if (isStreaming && cleanEnd === cleanText.length) {
        // Prevent premature redaction of variable-length PII touching the end of the streaming buffer.
        // Clamp maximum match length to 100 to prevent infinite buffer accumulation (OOM).
        const matchLength = cleanEnd - cleanStart;
        if (matchLength < 100) {
          if (endMatchIndex === undefined || start < endMatchIndex) {
            endMatchIndex = start;
          }
        }
      } else {
        ranges.push({
          start,
          end,
          replacement: pattern.replacement,
          pattern: pattern.name,
        });
      }

      if (!pattern.regex.global) {
        break;
      }
    }
  }

  const patternCounts = new Map<string, number>();
  for (const range of ranges) {
    patternCounts.set(range.pattern, (patternCounts.get(range.pattern) || 0) + 1);
  }
  for (const [name, count] of patternCounts.entries()) {
    const patternDef = activePatterns.find((p) => p.name === name);
    detections.push({
      pattern: name,
      count,
      severity: patternDef?.severity || "medium",
    });
  }

  if (options.recordStats) recordPiiDetections("response", detections);

  if (detections.length > 0) {
    if (mode === "warn") {
      console.warn(
        `[PII] Detected PII in response: ${detections.map((d) => `${d.pattern}(${d.count})`).join(", ")}`
      );
    } else if (mode === "block") {
      // Log the matched pattern types server-side, but never put them in the
      // thrown message — it can surface to the client via controller.error
      // (no internal detail in response/stream errors).
      console.warn(
        `[PII] Blocked response due to PII detection: ${detections.map((d) => d.pattern).join(", ")}`
      );
      throw new Error("[PII] Blocked response due to PII detection");
    }
  }

  let sanitized = text;
  if (mode === "redact" && ranges.length > 0) {
    // Sort ranges from right to left to avoid shifting offsets
    ranges.sort((a, b) => b.start - a.start);

    // Merge overlapping or adjacent ranges
    const mergedRanges: typeof ranges = [];
    for (const r of ranges) {
      if (mergedRanges.length === 0) {
        mergedRanges.push(r);
      } else {
        const last = mergedRanges[mergedRanges.length - 1];
        if (r.end >= last.start) {
          last.start = Math.min(r.start, last.start);
          last.end = Math.max(r.end, last.end);
        } else {
          mergedRanges.push(r);
        }
      }
    }

    // The same text as replacing the ranges one by one from the right, put together in one pass:
    // rebuilding the whole text for every range took quadratic time on an answer with many
    // matches. The text so far is text[0, kept) followed by the pieces in `tail` (last piece
    // first). A range always starts at or before `kept`; one that ends after `kept` (it overlaps
    // the one replaced before it) cuts its end off the front of the pieces, as the old slice did.
    const tail: string[] = [];
    let kept = text.length;
    for (const range of mergedRanges) {
      if (range.end <= kept) {
        if (range.end < kept) tail.push(text.slice(range.end, kept));
      } else {
        let drop = range.end - kept;
        while (drop > 0 && tail.length > 0) {
          const piece = tail.pop() as string;
          if (piece.length > drop) tail.push(piece.slice(drop));
          drop -= Math.min(drop, piece.length);
        }
      }
      tail.push(range.replacement);
      kept = range.start;
    }
    sanitized = text.slice(0, kept) + tail.reverse().join("");
  }

  return {
    text: mode === "redact" ? sanitized : text,
    detections,
    redacted: mode === "redact" && detections.length > 0,
    endMatchIndex,
  };
}

/**
 * Sanitize a streaming chunk (text content only).
 */
export function sanitizePIIChunk(chunk: string, isStopSignal = false): string {
  if (!isEnabled()) return chunk;
  // If it's a stop signal, we are flushing the final chunk, so we shouldn't treat it as a partial streaming buffer (force redaction)
  const { text } = sanitizePII(chunk, !isStopSignal);
  return text;
}

/**
 * Sanitize PII in a full response object (OpenAI-compatible format).
 */
export function sanitizePIIResponse(response: any): any {
  if (!isEnabled() || !response) return response;

  try {
    let visited = new WeakSet();
    // Deep sanitize the entire response object recursively
    const deepSanitize = (obj: any, depth = 0): any => {
      if (depth > 100) {
        throw new Error("Maximum sanitization depth exceeded");
      }
      if (!obj) return obj;
      if (typeof obj === "string") {
        return sanitizePII(obj, false, { recordStats: true }).text;
      }
      if (typeof obj === "object") {
        if (visited.has(obj)) {
          return "[CIRCULAR_REFERENCE_REDACTED]";
        }
        visited.add(obj);

        if (Array.isArray(obj)) {
          for (let i = 0; i < obj.length; i++) {
            obj[i] = deepSanitize(obj[i], depth + 1);
          }
        } else {
          for (const key of Object.keys(obj)) {
            // Skip known non-PII system metadata keys to optimize performance
            if (
              [
                "id",
                "model",
                "object",
                "created",
                "finish_reason",
                "finishReason",
                "role",
                "type",
                "index",
                "stop_reason",
              ].includes(key)
            ) {
              continue;
            }
            obj[key] = deepSanitize(obj[key], depth + 1);
          }
        }
      }
      return obj;
    };

    return withPiiPatternBatch(() => {
      visited = new WeakSet();
      return deepSanitize(response);
    });
  } catch (err: any) {
    if (err?.message?.startsWith("[PII] Blocked response")) {
      throw err;
    }
    // Fail secure — try raw string sanitization instead of failing open
    try {
      const serialized = JSON.stringify(response);
      const { text: sanitized } = sanitizePII(serialized, false, { recordStats: true });
      return JSON.parse(sanitized);
    } catch (fallbackErr) {
      // Suppress err.message — never surface upstream error detail to the client.
      // The underlying error is available in server logs.
      console.warn("[PII] Sanitization fallback failed:", err?.message);
      throw new Error("[PII] Blocked response due to sanitization failure");
    }
  }
}

// ── Checksum Validation Helpers ──

function isValidLuhn(digits: string): boolean {
  let sum = 0;
  let shouldDouble = false;
  for (let i = digits.length - 1; i >= 0; i--) {
    let digit = parseInt(digits[i], 10);
    if (shouldDouble) {
      digit *= 2;
      if (digit > 9) digit -= 9;
    }
    sum += digit;
    shouldDouble = !shouldDouble;
  }
  return sum % 10 === 0;
}

function isValidCPF(cpf: string): boolean {
  const digits = cpf.replace(/\D/g, "");
  if (digits.length !== 11) return false;
  if (/^(\d)\1{10}$/.test(digits)) return false;

  let sum = 0;
  for (let i = 0; i < 9; i++) {
    sum += parseInt(digits[i], 10) * (10 - i);
  }
  let rev = 11 - (sum % 11);
  if (rev === 10 || rev === 11) rev = 0;
  if (rev !== parseInt(digits[9], 10)) return false;

  sum = 0;
  for (let i = 0; i < 10; i++) {
    sum += parseInt(digits[i], 10) * (11 - i);
  }
  rev = 11 - (sum % 11);
  if (rev === 10 || rev === 11) rev = 0;
  if (rev !== parseInt(digits[10], 10)) return false;

  return true;
}

function isValidCNPJ(cnpj: string): boolean {
  const digits = cnpj.replace(/\D/g, "");
  if (digits.length !== 14) return false;
  if (/^(\d)\1{13}$/.test(digits)) return false;

  let size = 12;
  let numbers = digits.substring(0, size);
  const tempDigits = digits.substring(size);
  let sum = 0;
  let pos = size - 7;
  for (let i = size; i >= 1; i--) {
    sum += parseInt(numbers.charAt(size - i), 10) * pos--;
    if (pos < 2) pos = 9;
  }
  let result = sum % 11 < 2 ? 0 : 11 - (sum % 11);
  if (result !== parseInt(tempDigits.charAt(0), 10)) return false;

  size = 13;
  numbers = digits.substring(0, size);
  sum = 0;
  pos = size - 7;
  for (let i = size; i >= 1; i--) {
    sum += parseInt(numbers.charAt(size - i), 10) * pos--;
    if (pos < 2) pos = 9;
  }
  result = sum % 11 < 2 ? 0 : 11 - (sum % 11);
  if (result !== parseInt(tempDigits.charAt(1), 10)) return false;

  return true;
}
