/**
 * Runs the owner's PII patterns on text under a hard time budget.
 *
 * A regular expression the owner writes can take exponential or polynomial time on some text,
 * and no check of a pattern before it is saved finds every such pattern. So every run of an
 * owner's pattern happens inside a `vm` call with a timeout: when the time is up, V8 stops the
 * engine in the middle of its search (the run is interrupted, not measured afterwards).
 *
 * A pattern whose run reaches its budget is switched off: masking goes on without it, the
 * matches it found before the cut are still masked, the log says so once, and the PII settings
 * card shows it until the settings are saved again (a save compiles the patterns anew).
 *
 * A `vm` call with a timeout starts a watchdog thread (tens of microseconds), so the runs are
 * grouped: one call per pattern for one text, or per pattern for every text of a payload walk
 * (`runPiiPatternBatch`), never one call per string of a payload.
 */
import vm from "node:vm";

export interface BudgetedPattern {
  id: string;
  name: string;
  regex: RegExp;
  /** Set once the pattern's run reached its budget; it does not run again. */
  off?: boolean;
}

/** Start and end of every match, in the order String.prototype.match and replace find them. */
export type PatternSpans = number[];

/** A run may take 100 ms plus 50 ms per million characters it scans. */
const BUDGET_BASE_MS = 100;
const BUDGET_MS_PER_CHAR = 50 / 1_000_000;

export function piiPatternBudgetMs(chars: number): number {
  return BUDGET_BASE_MS + chars * BUDGET_MS_PER_CHAR;
}

const context = vm.createContext({ job: null as null | (() => void) });
const runner = new vm.Script("job()");

/** Run `job`, stopping it when `ms` is up. False when it was stopped. */
export function runWithinBudget(ms: number, job: () => void): boolean {
  context.job = job;
  try {
    runner.runInContext(context, { timeout: Math.max(1, Math.ceil(ms)) });
    return true;
  } catch (error) {
    if ((error as { code?: string } | null)?.code === "ERR_SCRIPT_EXECUTION_TIMEOUT") return false;
    throw error;
  } finally {
    context.job = null;
  }
}

// The match loop of String.prototype.match and replace: an empty match moves on by one
// character (one code point with the u flag). Every match is pushed as soon as it is found, so
// a run that is stopped keeps the matches before the stop.
function collectSpans(regex: RegExp, text: string, out: PatternSpans): void {
  regex.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = regex.exec(text)) !== null) {
    const start = match.index;
    const end = start + match[0].length;
    out.push(start, end);
    if (end === start) {
      const pair =
        regex.unicode &&
        end + 1 < text.length &&
        text.charCodeAt(end) >= 0xd800 &&
        text.charCodeAt(end) <= 0xdbff &&
        text.charCodeAt(end + 1) >= 0xdc00 &&
        text.charCodeAt(end + 1) <= 0xdfff;
      regex.lastIndex = end + (pair ? 2 : 1);
    }
  }
}

/** One owner pattern on one text, under `ms`. `finished` is false when the run was stopped. */
export function scanWithinBudget(regex: RegExp, text: string, ms: number) {
  const spans: PatternSpans = [];
  const finished = runWithinBudget(ms, () => collectSpans(regex, text, spans));
  regex.lastIndex = 0;
  return { spans, finished };
}

// ── What the owner sees ─────────────────────────────────────────────────────

export interface PiiPatternState {
  reason: string;
  message: string;
}

const states = new Map<string, PiiPatternState>();

/** Patterns that do not run now, by pattern id. */
export function getPiiPatternStates(): Record<string, PiiPatternState> {
  return Object.fromEntries(states);
}

/** Forget the states; called when the patterns are compiled anew. */
export function resetPiiPatternStates(): void {
  states.clear();
}

/** A pattern that is not used: shown in the settings card and logged once. */
export function notePiiPatternNotUsed(
  pattern: { id: string; name: string },
  reason: string,
  message: string
): void {
  if (states.has(pattern.id)) return;
  states.set(pattern.id, { reason, message });
  console.warn(
    `[PII] Custom pattern "${pattern.name}" (${pattern.id}) is switched off: ${message}. ` +
      "Masking goes on without it until the PII settings are saved again."
  );
}

export const PII_TIME_LIMIT_MESSAGE = "Pattern ran past its time limit";

function switchOff(pattern: BudgetedPattern): void {
  pattern.off = true;
  const name = pattern.name.startsWith("custom:") ? pattern.name.slice(7) : pattern.name;
  notePiiPatternNotUsed({ id: pattern.id, name }, "time_limit", PII_TIME_LIMIT_MESSAGE);
}

// ── Batches ─────────────────────────────────────────────────────────────────

interface Batch {
  patterns: readonly BudgetedPattern[];
  collecting: boolean;
  wanted: Map<BudgetedPattern, Set<string>>;
  found: Map<BudgetedPattern, Map<string, PatternSpans>>;
  leftMs: Map<BudgetedPattern, number>;
}

let batch: Batch | null = null;
const NO_SPANS: PatternSpans = [];

/**
 * Run `walk` (a synchronous walk over a payload that masks its strings) with the owner's
 * patterns grouped: the first run only notes the texts the patterns will scan (the sanitizers
 * return at once while `isCollectingPiiBatch()`), then each pattern scans all of them in one
 * bounded call, then `walk` runs again and reads the matches. Without patterns `walk` runs once,
 * as before.
 */
export function runPiiPatternBatch<T>(patterns: readonly BudgetedPattern[], walk: () => T): T {
  if (batch || !patterns.some((pattern) => !pattern.off)) return walk();
  const current: Batch = {
    patterns,
    collecting: true,
    wanted: new Map(),
    found: new Map(),
    leftMs: new Map(),
  };
  batch = current;
  try {
    walk();
    current.collecting = false;
    for (const [pattern, texts] of current.wanted) scanBatch(current, pattern, [...texts]);
    return walk();
  } finally {
    batch = null;
  }
}

export function isCollectingPiiBatch(): boolean {
  return batch?.collecting === true;
}

/** In the first run of a batch: the text these patterns (by default the batch's) will scan. */
export function notePiiBatchText(
  patterns: readonly BudgetedPattern[] | undefined,
  text: string
): void {
  if (!batch?.collecting) return;
  for (const pattern of patterns ?? batch.patterns) {
    if (pattern.off) continue;
    let texts = batch.wanted.get(pattern);
    if (!texts) batch.wanted.set(pattern, (texts = new Set()));
    texts.add(text);
  }
}

function scanBatch(current: Batch, pattern: BudgetedPattern, texts: string[]): void {
  if (pattern.off) return;
  const found = new Map<string, PatternSpans>();
  current.found.set(pattern, found);
  const budgetMs = piiPatternBudgetMs(texts.reduce((sum, text) => sum + text.length, 0));
  const start = performance.now();
  const finished = runWithinBudget(budgetMs, () => {
    for (const text of texts) {
      const spans: PatternSpans = [];
      found.set(text, spans);
      collectSpans(pattern.regex, text, spans);
    }
  });
  pattern.regex.lastIndex = 0;
  current.leftMs.set(pattern, budgetMs - (performance.now() - start));
  if (!finished) switchOff(pattern);
}

/**
 * The matches of each pattern in `text`. Inside a batch they come from its grouped run, or, for
 * a text the first run did not note, from a run under what is left of the pattern's budget;
 * outside a batch each pattern runs once on the text under its own budget.
 */
export function piiPatternSpans(
  patterns: readonly BudgetedPattern[],
  text: string
): PatternSpans[] {
  return patterns.map((pattern) => {
    const known = batch?.found.get(pattern)?.get(text);
    if (known) return known;
    if (pattern.off) return NO_SPANS;
    const left = batch?.leftMs.get(pattern);
    const budgetMs = left ?? piiPatternBudgetMs(text.length);
    const start = performance.now();
    const { spans, finished } = scanWithinBudget(pattern.regex, text, budgetMs);
    if (left !== undefined) batch?.leftMs.set(pattern, left - (performance.now() - start));
    if (!finished) switchOff(pattern);
    return spans;
  });
}

/** The first non-empty match that starts at or after `from`, as the sanitizer's `find` gives it. */
export function nextPatternSpan(
  spans: PatternSpans,
  from: number
): { index: number; end: number } | null {
  let low = 0;
  let high = spans.length / 2;
  while (low < high) {
    const middle = (low + high) >> 1;
    if (spans[middle * 2] < from) low = middle + 1;
    else high = middle;
  }
  for (let i = low * 2; i < spans.length; i += 2) {
    if (spans[i + 1] > spans[i]) return { index: spans[i], end: spans[i + 1] };
  }
  return null;
}
