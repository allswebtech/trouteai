/**
 * Operator-defined PII masking patterns: compile, gate and preview.
 *
 * Every pattern passes the same gate before it is stored or previewed: a length cap, a flag
 * allow-list, a syntax read that writes the pattern again from its tokens (only what was read is
 * compiled), a compile check, the `safe-regex` star-height check, a timed probe run, and a
 * refusal of patterns that match the empty string (a global regex that matches "" never
 * advances) or a redaction placeholder. The `safe-regex` check and the probe are a courtesy:
 * they refuse many slow patterns, not all of them. What keeps a request, the save and the
 * preview from stalling is the time budget every run of a pattern has (piiPatternBudget.ts).
 * A stored pattern that fails the gate when the patterns are compiled for use (hand-edited DB
 * row) is not run, and the settings card shows why.
 */

import safeRegex from "safe-regex";
import { readRegExpSource } from "@trouteai/open-sse/utils/regexSyntax.ts";
import { PII_CUSTOM_PATTERN_LIMITS } from "@/shared/constants/piiTypes";
import {
  PII_TIME_LIMIT_MESSAGE,
  notePiiPatternNotUsed,
  piiPatternBudgetMs,
  resetPiiPatternStates,
  runWithinBudget,
  scanWithinBudget,
  threadCpuMs,
  type BudgetedPattern,
  type PatternSpans,
} from "@/shared/utils/piiPatternBudget";

export type PiiCustomPatternType = "regex" | "wildcard";

export interface PiiCustomPattern {
  id: string;
  name: string;
  type: PiiCustomPatternType;
  pattern: string;
  flags?: string;
  enabled: boolean;
}

export interface CompiledPiiRule extends BudgetedPattern {
  replacement: string;
}

export type PiiPatternRejection =
  | "too_long"
  | "invalid_flags"
  | "invalid"
  | "unsafe"
  | "matches_empty"
  | "matches_placeholder"
  | "time_limit";

export type PiiPatternCompileResult =
  { ok: true; regex: RegExp } | { ok: false; reason: PiiPatternRejection };

export const CUSTOM_PII_REPLACEMENT = "[CUSTOM_REDACTED]";

// Redaction tokens the sanitizers write. A custom rule that matched one of them
// would re-redact its own output on every pass of the streaming window.
const REDACTION_PLACEHOLDERS = [
  CUSTOM_PII_REPLACEMENT,
  "[EMAIL_REDACTED]",
  "[SSN_REDACTED]",
  "[CC_REDACTED]",
  "[CARD_REDACTED]",
  "[PHONE_REDACTED]",
  "[CPF_REDACTED]",
  "[CNPJ_REDACTED]",
  "[IP_REDACTED]",
  "[AWS_KEY_REDACTED]",
  "[API_KEY_REDACTED]",
];

/** Upper bound for one `*` in a wildcard, so a wildcard can never scan a whole token. */
const WILDCARD_SPAN = 64;
const ALLOWED_FLAGS = new Set(["g", "i", "m", "s", "u"]);

export const PII_PATTERN_REJECTION_MESSAGES: Record<PiiPatternRejection, string> = {
  too_long: `Pattern must be 1-${PII_CUSTOM_PATTERN_LIMITS.maxPatternLength} characters`,
  invalid_flags: "Flags may only contain g, i, m, s and u",
  invalid: "Pattern is not a valid regular expression",
  unsafe: "Pattern rejected: potentially catastrophic backtracking (ReDoS)",
  matches_empty: "Pattern must not match an empty string",
  matches_placeholder: "Pattern must not match a redaction placeholder such as [CUSTOM_REDACTED]",
  time_limit: PII_TIME_LIMIT_MESSAGE,
};

/**
 * Wildcard → regex source. `*` is a bounded run of non-whitespace, `?` one
 * non-whitespace character; everything else is literal. Consecutive `*` collapse
 * into one so `**` cannot stack two quantifiers.
 */
export function wildcardToRegexSource(pattern: string): string {
  let out = "";
  let previousWasStar = false;
  for (const ch of pattern) {
    if (ch === "*") {
      if (!previousWasStar) out += `\\S{0,${WILDCARD_SPAN}}`;
      previousWasStar = true;
      continue;
    }
    previousWasStar = false;
    out += ch === "?" ? "\\S" : ch.replace(/[.*+?^${}()|[\]\\/]/g, "\\$&");
  }
  return out;
}

// `safe-regex` is a static star-height check and accepts overlapping alternations such as
// `(x|xx)+$` or `(ab|a|b)+$`, which take exponential time on a run of `x` or of `ab`, and
// overlapping neighbours such as `\d+\d+x` or `(?:ab)+(?:ab)+(?:ab)+#`, which take cubic time
// on a run of digits or of `ab`. At save time the pattern runs on long runs of a few common
// characters, of each plain character the pattern names and of each run of plain characters it
// names (the period of a repeated group); a pattern that does not finish them within the probe's
// deadline is refused. At 2048 characters a pattern that is at most quadratic stays near 4 ms, a
// cubic one takes seconds. The probe tries only these run shapes, so it misses some slow
// patterns; those are stopped by the budget of each run (piiPatternBudget.ts).
const PROBE_RUN_CHARS = ["a", "\u00e9", "1", " ", "-", "_", "."];
const PROBE_PATTERN_CHARS = 8;
const PROBE_RUN_LENGTH = 2048;
/**
 * For the whole gate of one pattern (every probe run and the empty and placeholder tests), in
 * the CPU time of the thread that runs it, on a computer as fast as a common server.
 */
const PROBE_DEADLINE_MS = 100;

// A slower computer, or one whose cores are shared with other work, takes longer for the same
// probe, so the gate's budget follows the computer: a plain quadratic scan of one probe run (a
// run of letters, then a letter the run does not hold) is timed in the thread's CPU time right
// before. A pattern that is at most quadratic, as the probe means to let pass, costs about one
// such scan per probe run (at most 23 runs); a cubic one costs hundreds of them on its first
// slow run. The budget is PROBE_REFERENCE_SCANS such scans, at least PROBE_DEADLINE_MS (a common
// server lands there) and at most PROBE_CEILING_MS on any computer.
const PROBE_REFERENCE_SCANS = 34;
const PROBE_CEILING_MS = 1000;
const REFERENCE_REGEX = /\S+x/;
const REFERENCE_RUN = "a".repeat(PROBE_RUN_LENGTH) + "!";
const REFERENCE_KEEP_MS = 5000;
// On many systems a thread's CPU clock moves only at the scheduler's tick (1 ms at 1000 Hz), about a
// quarter of one scan, so a scan timed alone read as three or five quarters of itself and the
// budget moved with it. The scans are timed REFERENCE_SCANS_TIMED at a time and the faster of two
// such groups counts (a process's first scan runs before the pattern is compiled to machine code).
const REFERENCE_SCANS_TIMED = 4;
let reference: { at: number; ms: number } | null = null;

/** The gate's budget on this computer now, in CPU ms (see above). */
export function piiProbeBudgetMs(): number {
  const now = Date.now();
  if (!reference || now - reference.at > REFERENCE_KEEP_MS) {
    let fastest = Infinity;
    for (let i = 0; i < 2; i++) {
      const cpuAt = threadCpuMs();
      for (let scan = 0; scan < REFERENCE_SCANS_TIMED; scan++) REFERENCE_REGEX.test(REFERENCE_RUN);
      fastest = Math.min(fastest, (threadCpuMs() - cpuAt) / REFERENCE_SCANS_TIMED);
    }
    reference = { at: now, ms: fastest };
  }
  const budget = PROBE_REFERENCE_SCANS * reference.ms;
  return Math.min(PROBE_CEILING_MS, Math.max(PROBE_DEADLINE_MS, budget));
}

function probeChars(literals: readonly string[]): string[] {
  const chars = [...PROBE_RUN_CHARS];
  for (const ch of literals) {
    if (chars.length >= PROBE_RUN_CHARS.length + PROBE_PATTERN_CHARS) break;
    if (!chars.includes(ch)) chars.push(ch);
  }
  return chars;
}

// The gate's runs of the pattern, in one bounded run: the probe runs (at save and preview), then
// the empty-string and placeholder tests, under the probe's budget; without the probe (stored
// patterns compiled for use) only the tests, under PROBE_DEADLINE_MS. A pattern stopped by the
// budget is unsafe. The timing of the budget counts toward the gate's ceiling of wall time.
function gateRuns(
  regex: RegExp,
  single: RegExp,
  read: { literals: readonly string[]; sequences: readonly string[] },
  probe: boolean
): PiiPatternRejection | null {
  let verdict: PiiPatternRejection | null = null;
  const since = performance.now();
  const budgetMs = probe ? piiProbeBudgetMs() : PROBE_DEADLINE_MS;
  const finished = runWithinBudget(
    budgetMs,
    () => {
      verdict = null;
      for (const period of probe ? [...probeChars(read.literals), ...read.sequences] : []) {
        regex.lastIndex = 0;
        regex.test(period.repeat(Math.ceil(PROBE_RUN_LENGTH / period.length)) + "!");
      }
      if (single.test("")) verdict = "matches_empty";
      else if (REDACTION_PLACEHOLDERS.some((placeholder) => single.test(placeholder))) {
        verdict = "matches_placeholder";
      }
    },
    since
  );
  regex.lastIndex = 0;
  return finished ? verdict : "unsafe";
}

function normalizeFlags(flags: string | undefined): string | null {
  const unique = new Set<string>();
  for (const flag of flags ?? "") {
    if (!ALLOWED_FLAGS.has(flag)) return null;
    unique.add(flag);
  }
  unique.add("g");
  return Array.from(unique).join("");
}

/**
 * The gate. `probe: false` leaves out the probe runs: used when stored patterns are compiled
 * for use, where every run has its own budget, so a request never waits for the probe.
 */
export function compilePiiCustomPattern(
  input: { type: PiiCustomPatternType; pattern: string; flags?: string },
  options: { probe?: boolean } = {}
): PiiPatternCompileResult {
  const pattern = typeof input.pattern === "string" ? input.pattern : "";
  if (pattern.length === 0 || pattern.length > PII_CUSTOM_PATTERN_LIMITS.maxPatternLength) {
    return { ok: false, reason: "too_long" };
  }
  const flags = normalizeFlags(input.flags);
  if (flags === null) return { ok: false, reason: "invalid_flags" };

  const read =
    input.type === "wildcard"
      ? { source: wildcardToRegexSource(pattern), literals: [], sequences: [] }
      : readRegExpSource(pattern, flags.includes("u"));
  if (!read) return { ok: false, reason: "invalid" };
  const source = read.source;
  let regex: RegExp;
  try {
    regex = new RegExp(source, flags);
  } catch {
    return { ok: false, reason: "invalid" };
  }
  if (!safeRegex(regex)) return { ok: false, reason: "unsafe" };
  const single = new RegExp(source, flags.replace("g", ""));
  const rejection = gateRuns(regex, single, read, options.probe !== false);
  return rejection ? { ok: false, reason: rejection } : { ok: true, regex };
}

/**
 * Compile the enabled patterns for use. One that fails the gate is not run; the settings card
 * shows why and the log says so once. Each compile starts with no pattern switched off.
 */
export function compilePiiCustomRules(patterns: readonly PiiCustomPattern[] | null | undefined) {
  resetPiiPatternStates();
  const rules: CompiledPiiRule[] = [];
  for (const entry of patterns ?? []) {
    if (rules.length >= PII_CUSTOM_PATTERN_LIMITS.maxPatterns) break;
    if (!entry || entry.enabled === false) continue;
    const compiled = compilePiiCustomPattern(entry, { probe: false });
    if ("reason" in compiled) {
      const reason = compiled.reason;
      notePiiPatternNotUsed(entry, reason, PII_PATTERN_REJECTION_MESSAGES[reason]);
      continue;
    }
    rules.push({
      id: entry.id,
      name: `custom:${entry.name}`,
      regex: compiled.regex,
      replacement: CUSTOM_PII_REPLACEMENT,
    });
  }
  return rules;
}

/** `text` with every span replaced by what `replace` gives for it, as String.prototype.replace does. */
export function replacePatternSpans(
  text: string,
  spans: PatternSpans,
  replace: (match: string, start: number) => string
): string {
  if (spans.length === 0) return text;
  let out = "";
  let cursor = 0;
  for (let i = 0; i < spans.length; i += 2) {
    out += text.slice(cursor, spans[i]) + replace(text.slice(spans[i], spans[i + 1]), spans[i]);
    cursor = spans[i + 1];
  }
  return out + text.slice(cursor);
}

const MAX_PREVIEW_MATCHES = 50;

/** Dry run of one pattern against a sample, for the dashboard "Test" button. */
export function previewPiiCustomPattern(input: {
  type: PiiCustomPatternType;
  pattern: string;
  flags?: string;
  sampleText: string;
}) {
  const compiled = compilePiiCustomPattern(input);
  // `in` narrows the union without strictNullChecks (the dashboard tsconfig).
  if ("reason" in compiled) return { valid: false as const, reason: compiled.reason };
  const text = input.sampleText;
  const run = scanWithinBudget(compiled.regex, text, piiPatternBudgetMs(text.length));
  if (!run.finished) return { valid: false as const, reason: "time_limit" as const };
  const spans = run.spans;
  const matches: string[] = [];
  for (let i = 0; i < spans.length && matches.length < MAX_PREVIEW_MATCHES; i += 2) {
    matches.push(text.slice(spans[i], spans[i + 1]));
  }
  return {
    valid: true as const,
    matches,
    count: spans.length / 2,
    preview: replacePatternSpans(text, spans, () => CUSTOM_PII_REPLACEMENT),
  };
}
