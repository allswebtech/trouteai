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
 * A `vm` call with a timeout starts a watchdog thread (about 0.1 ms, far more than an ordinary
 * pattern takes on a text), so the runs are grouped: one call for all patterns on one text, or
 * for all patterns on every text of a payload walk (`runPiiPatternBatch`), never one call per
 * pattern or per string while the patterns finish in time. Each pattern is still judged on its
 * own budget (`runPatterns`).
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

/**
 * A run may take 100 ms plus 50 ms per million characters it scans, counted in the CPU time of
 * the thread that runs it: what the pattern itself costs, not how slow or busy the computer is.
 */
const BUDGET_BASE_MS = 100;
const BUDGET_MS_PER_CHAR = 50 / 1_000_000;

export function piiPatternBudgetMs(chars: number): number {
  return BUDGET_BASE_MS + chars * BUDGET_MS_PER_CHAR;
}

/**
 * V8 stops the engine by wall time, which a slow or busy computer stretches (a CPU quota, other
 * work on every core). So a run stopped before its thread had its budget of CPU time runs again
 * with the wall time that budget takes at the share of the CPU it got, and is stopped for good
 * once it had its budget of CPU time or, whatever it got, this many times its budget of wall
 * time in all: the ceiling no pattern passes on any computer.
 */
export const PII_WALL_CEILING_FACTOR = 10;

/**
 * The tries themselves end one budget before that ceiling: the room for the stop of the last
 * one to arrive late on a computer that holds the thread (a CPU quota holds it for up to its
 * period, 100 ms by default), so the ceiling holds there too.
 */
const TRY_CEILING_FACTOR = PII_WALL_CEILING_FACTOR - 1;

/** A stop is the pattern's own when its thread had at least this share of the budget in CPU. */
const OWN_STOP_SHARE = 0.9;

/** A try shorter than this says too little about the computer to stretch the next one. */
const MIN_TRY_FOR_SHARE_MS = 10;

/**
 * What a grouped call adds to the wall time of its first pattern, so the patterns that ran
 * before the one that is cut do not take from its budget (ordinary patterns take microseconds).
 */
const GROUP_ROOM_MS = 5;

/** CPU time of this thread in ms. */
export const threadCpuMs: () => number =
  typeof process.threadCpuUsage === "function"
    ? () => {
        const used = process.threadCpuUsage();
        return (used.user + used.system) / 1000;
      }
    : () => {
        const used = process.cpuUsage();
        return (used.user + used.system) / 1000;
      };

const context = vm.createContext({ job: null as null | (() => void) });
const runner = new vm.Script("job()");

/** One try of `job`, stopped when `wallMs` of wall time are up. False when it was stopped. */
function tryWithin(wallMs: number, job: () => void): boolean {
  context.job = job;
  try {
    runner.runInContext(context, { timeout: Math.max(1, Math.ceil(wallMs)) });
    return true;
  } catch (error) {
    if ((error as { code?: string } | null)?.code === "ERR_SCRIPT_EXECUTION_TIMEOUT") return false;
    throw error;
  } finally {
    context.job = null;
  }
}

/** The wall time `budgetMs` of CPU takes at the share of the CPU a stopped try had. */
function stretchedWallMs(budgetMs: number, cpuMs: number, wallMs: number): number {
  if (wallMs < MIN_TRY_FOR_SHARE_MS) return budgetMs;
  const share = cpuMs / wallMs;
  if (share >= OWN_STOP_SHARE) return budgetMs;
  return (budgetMs / Math.max(share, 1 / PII_WALL_CEILING_FACTOR)) * 1.25;
}

/**
 * Run `job` until it ends or has had `ms` of this thread's CPU time; false when it was stopped.
 * A try that a slow or busy computer cut short is started again from the beginning, so `job`
 * must start from a clean state each time it is called. In all it never takes more than
 * PII_WALL_CEILING_FACTOR times `ms` of wall time.
 */
export function runWithinBudget(ms: number, job: () => void): boolean {
  const ceilingAt = performance.now() + ms * TRY_CEILING_FACTOR;
  let wallMs = ms;
  for (;;) {
    const cpuAt = threadCpuMs();
    const startedAt = performance.now();
    if (tryWithin(wallMs, job)) return true;
    const cpu = threadCpuMs() - cpuAt;
    const now = performance.now();
    const left = ceilingAt - now;
    if (cpu >= ms * OWN_STOP_SHARE || left < 1) return false;
    wallMs = Math.min(left, stretchedWallMs(ms, cpu, now - startedAt));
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
  const finished = runWithinBudget(ms, () => {
    spans.length = 0;
    collectSpans(regex, text, spans);
  });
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

// ── Grouped runs ────────────────────────────────────────────────────────────

interface PatternRun {
  pattern: BudgetedPattern;
  texts: readonly string[];
  /** Of this thread's CPU time. */
  budgetMs: number;
  /** The matches in each text, in the order of `texts` (fewer when the run was stopped). */
  spans: PatternSpans[];
  /** The CPU time the pattern's own last run took. */
  cpuMs: number;
  /** The wall time of its tries that were stopped, and the wall time its next try gets. */
  stoppedWallMs: number;
  nextWallMs: number;
}

const newRun = (
  pattern: BudgetedPattern,
  texts: readonly string[],
  budgetMs: number
): PatternRun => ({
  pattern,
  texts,
  budgetMs,
  spans: [],
  cpuMs: 0,
  stoppedWallMs: 0,
  nextWallMs: budgetMs,
});

/**
 * Run the patterns one after the other in as few bounded calls as it takes: one, while they
 * finish in time. Each pattern is judged on its own budget of CPU time, as if it ran alone. One
 * whose own run takes longer is switched off: when its run was stopped the matches before the
 * stop stay, when it finished just past its budget all of its matches stay. One that is stopped
 * before it had its budget of CPU time (the patterns before it in the call used part of the
 * time, or the computer gave it only part of the CPU) runs again, first in a new call, with the
 * wall time its budget takes at the share of the CPU it got, until PII_WALL_CEILING_FACTOR times
 * its budget of wall time are spent.
 */
function runPatterns(runs: readonly PatternRun[]): void {
  let next = 0;
  while (next < runs.length) {
    const first = next;
    let done = first; // the runs before it finished in this call
    let running = -1; // the run in progress, and when it started
    let startedAt = 0;
    let cpuAt = 0;
    const lead = runs[first];
    const ceilingLeft = lead.budgetMs * TRY_CEILING_FACTOR - lead.stoppedWallMs;
    const calledAt = performance.now();
    const finished = tryWithin(Math.min(lead.nextWallMs, ceilingLeft) + GROUP_ROOM_MS, () => {
      for (let i = first; i < runs.length; i++) {
        const run = runs[i];
        run.spans = [];
        running = i;
        startedAt = performance.now();
        cpuAt = threadCpuMs();
        for (const text of run.texts) {
          const spans: PatternSpans = [];
          run.spans.push(spans);
          collectSpans(run.pattern.regex, text, spans);
        }
        run.cpuMs = threadCpuMs() - cpuAt;
        done = i + 1;
      }
    });
    const cpuStop = threadCpuMs();
    const stoppedAt = performance.now();
    for (let i = first; i < done; i++) {
      if (runs[i].cpuMs > runs[i].budgetMs) switchOff(runs[i].pattern);
    }
    next = done;
    if (!finished && running === -1) {
      // stopped before the first run began (the process stood still): the time counts for it
      lead.stoppedWallMs += stoppedAt - calledAt;
      if (lead.stoppedWallMs >= lead.budgetMs * TRY_CEILING_FACTOR - GROUP_ROOM_MS) {
        switchOff(lead.pattern);
        next = first + 1;
      }
    } else if (!finished && done < runs.length && running === done) {
      const cut = runs[done];
      const wall = stoppedAt - startedAt;
      cut.cpuMs = cpuStop - cpuAt;
      cut.stoppedWallMs += wall;
      const ceilingReached = cut.stoppedWallMs >= cut.budgetMs * TRY_CEILING_FACTOR - GROUP_ROOM_MS;
      if (cut.cpuMs >= cut.budgetMs * OWN_STOP_SHARE || ceilingReached) {
        switchOff(cut.pattern);
        next = done + 1;
      } else {
        cut.nextWallMs = stretchedWallMs(cut.budgetMs, cut.cpuMs, wall);
      }
    }
  }
  for (const run of runs) run.pattern.regex.lastIndex = 0;
}

// ── Batches ─────────────────────────────────────────────────────────────────

interface Batch {
  patterns: readonly BudgetedPattern[];
  collecting: boolean;
  wanted: Map<BudgetedPattern, Set<string>>;
  found: Map<BudgetedPattern, Map<string, PatternSpans>>;
  /** What is left of each pattern's budget for the texts the first run did not note. */
  rescanLeftMs: Map<BudgetedPattern, number>;
}

let batch: Batch | null = null;
const NO_SPANS: PatternSpans = [];

/**
 * Run `walk` (a synchronous walk over a payload that masks its strings) with the owner's
 * patterns grouped: the first run only notes the texts the patterns will scan (the sanitizers
 * return at once while `isCollectingPiiBatch()`), then the patterns scan all of them in one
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
    rescanLeftMs: new Map(),
  };
  batch = current;
  try {
    walk();
    current.collecting = false;
    scanBatch(current);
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

// Each pattern's budget is the one for all the characters it scans in the batch.
function scanBatch(current: Batch): void {
  const runs: PatternRun[] = [];
  for (const [pattern, noted] of current.wanted) {
    if (pattern.off) continue;
    const texts = [...noted];
    const chars = texts.reduce((sum, text) => sum + text.length, 0);
    runs.push(newRun(pattern, texts, piiPatternBudgetMs(chars)));
  }
  runPatterns(runs);
  for (const run of runs) {
    const found = new Map<string, PatternSpans>();
    run.spans.forEach((spans, i) => found.set(run.texts[i], spans));
    current.found.set(run.pattern, found);
  }
}

/**
 * The matches of each pattern in `text`, all patterns in one bounded call. Outside a batch each
 * pattern has its own budget for the text. Inside a batch the matches come from its grouped run;
 * a text the first run did not note (the request masker's text after a built-in rule changed
 * it) is scanned under a budget of its own: the texts a pattern scans this way in one batch
 * share one budget for their characters, as if they were one text, so these runs neither take
 * from the grouped run's budget nor, together, cost more than one more budget.
 */
export function piiPatternSpans(
  patterns: readonly BudgetedPattern[],
  text: string
): PatternSpans[] {
  const result: PatternSpans[] = [];
  const runs: PatternRun[] = [];
  const places: number[] = [];
  patterns.forEach((pattern, i) => {
    const known = batch?.found.get(pattern)?.get(text);
    if (known || pattern.off) {
      result[i] = known ?? NO_SPANS;
      return;
    }
    const left = batch ? (batch.rescanLeftMs.get(pattern) ?? BUDGET_BASE_MS) : BUDGET_BASE_MS;
    runs.push(newRun(pattern, [text], left + text.length * BUDGET_MS_PER_CHAR));
    places.push(i);
  });
  if (runs.length === 0) return result;
  runPatterns(runs);
  runs.forEach((run, k) => {
    result[places[k]] = run.spans[0] ?? NO_SPANS;
    if (batch) batch.rescanLeftMs.set(run.pattern, Math.max(0, run.budgetMs - run.cpuMs));
  });
  return result;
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
