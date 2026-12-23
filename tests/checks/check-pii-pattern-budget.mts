// The owner's PII patterns run under a hard time budget wherever they meet text: the request
// masker, the response sanitizer, the log payload walk, the save gate and the preview. A
// pattern that is slow on some text (the gate's probe does not find them all) is stopped in the
// middle of its search when its budget is up; the request completes, the pattern is switched
// off, the log says so once and the settings show it. Ordinary patterns mask as before, and
// with no pattern saved no bounded call is made at all. All patterns on a text (or on every text
// of a payload) run in one bounded call while they finish in time, and each is still judged on
// its own budget: none is switched off for time the others used, and inside a payload a text
// that a built-in rule changed is scanned under a budget of its own, not what the first run left,
// in the same call (not one call per message).
// A budget is CPU time of the thread: on a slow or busy computer (a CPU quota, other work on every
// core) a stopped run gets more wall time, never more than the ceiling, so this check holds there
// too. On a computer that gives the thread its CPU a slow pattern is stopped at about its budget.
//   DATA_DIR=$(mktemp -d) npx tsx --tsconfig tsconfig.json tests/checks/check-pii-pattern-budget.mts
import vm from "node:vm";

process.env.PII_RESPONSE_SANITIZATION = "true";
process.env.PII_RESPONSE_SANITIZATION_MODE = "redact";
process.env.PII_REDACTION_ENABLED = "true";

const write = (line: string) => process.stdout.write(line + "\n");
const warnings: string[] = [];
for (const k of ["log", "info", "debug", "error"] as const) console[k] = () => {};
console.warn = (...args: unknown[]) => void warnings.push(args.map(String).join(" "));

// every bounded run is one vm call: count them, keep the time limit each was given, and the wall
// and CPU time of the thread each took
let boundedCalls = 0;
let limits: number[] = [];
let calls: Array<{ ms: number; cpuMs: number }> = [];
const cpuNowMs = () => {
  const used = process.threadCpuUsage ? process.threadCpuUsage() : process.cpuUsage();
  return (used.user + used.system) / 1000;
};
const realRunInContext = vm.Script.prototype.runInContext;
vm.Script.prototype.runInContext = function (...args: Parameters<typeof realRunInContext>) {
  boundedCalls++;
  const options = args[1];
  if (options && typeof options === "object" && "timeout" in options) {
    limits.push(Number(options.timeout));
  }
  const cpuAt = cpuNowMs();
  const startedAt = performance.now();
  try {
    return realRunInContext.apply(this, args);
  } finally {
    calls.push({ ms: performance.now() - startedAt, cpuMs: cpuNowMs() - cpuAt });
  }
};
// The budget runner starts a stopped try again only when the computer cut it short: the pattern
// had less than its budget in CPU. A first try has the wall time of its budget at 0.9 of the CPU
// and a later one more, so the call had less than 0.9 of its wall time in CPU (0.95 leaves room
// for the call's own setup). Anything else must have run in one call.
const CUT_SHORT_SHARE = 0.95;
const oneCallOrRetriesOfCutTries = () =>
  boundedCalls === 1 ||
  (boundedCalls <= 3 &&
    calls.length === boundedCalls &&
    calls.slice(0, -1).every((call) => call.cpuMs < call.ms * CUT_SHORT_SHARE));
const callShares = () =>
  calls.map((call) => `${call.cpuMs.toFixed(0)}/${call.ms.toFixed(0)} ms`).join(", ");

const { sanitizePII } = await import("../../src/lib/piiSanitizer.ts");
const { processPII } = await import("../../src/shared/utils/inputSanitizer.ts");
const { PIIMaskerGuardrail } = await import("../../src/lib/guardrails/piiMasker.ts");
const { sanitizePayloadPII } = await import("../../src/lib/logPayloads.ts");
const { setPiiSettings } = await import("../../src/lib/db/piiSettings.ts");
const { getPiiRuleConfig, resetPiiRuleConfig } = await import("../../src/lib/pii/piiRuleConfig.ts");
const { updatePiiSettingsSchema } =
  await import("../../src/shared/validation/schemas/piiSettings.ts");
const { compilePiiCustomPattern, compilePiiCustomRules, previewPiiCustomPattern } =
  await import("../../src/shared/utils/piiCustomPatterns.ts");
const {
  PII_WALL_CEILING_FACTOR,
  getPiiPatternStates,
  piiPatternBudgetMs,
  piiPatternSpans,
  runPiiPatternBatch,
  threadCpuMs,
} = await import("../../src/shared/utils/piiPatternBudget.ts");
const { piiProbeBudgetMs } = await import("../../src/shared/utils/piiCustomPatterns.ts");

let failed = 0;
const check = (name: string, ok: boolean, detail = "") => {
  if (!ok) failed++;
  write(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`);
};
const timed = <T,>(fn: () => T) => {
  const cpuAt = threadCpuMs();
  const start = performance.now();
  const value = fn();
  return { value, ms: performance.now() - start, cpuMs: threadCpuMs() - cpuAt };
};
// room for a busy test computer on top of the budget
const SLACK_MS = 250;
// What a stopped run may take for a budget of `budgetMs`: about the budget of the thread's CPU
// time (a try a slow computer cut short and the one after it add at most about two more
// budgets), and the ceiling of wall time on any computer.
// A row that times a whole call (the built-in rules and the ordinary pattern too) passes `rest`:
// the same call on the same text without the slow pattern, timed just before on this computer.
// On a busy computer the rest of a call on 200 KB costs more CPU time as well (cache and core
// sharing), so the bound is what the slow pattern added on top of it, not a bare time.
// A row that also passes its bounded calls (`tries`) shows whether the computer held the thread
// in one of them (a try of 10 ms or more with less than CUT_SHORT_SHARE of its wall time in CPU).
// Such a try runs again with the wall time its budget takes at the share it got; when other work
// ends meanwhile, the next try gets more of the CPU and more CPU time than three budgets. Then
// only the ceiling of wall time holds, as on any computer.
type Spent = { ms: number; cpuMs: number };
const NOTHING: Spent = { ms: 0, cpuMs: 0 };
const held = (tries: Spent[]) =>
  tries.some((call) => call.ms >= 10 && call.cpuMs < call.ms * CUT_SHORT_SHARE);
const withinBudget = (run: Spent, budgetMs: number, rest: Spent = NOTHING, tries: Spent[] = []) =>
  (run.cpuMs < rest.cpuMs + 3 * budgetMs + SLACK_MS || held(tries)) &&
  run.ms < rest.ms + PII_WALL_CEILING_FACTOR * budgetMs + SLACK_MS;
const spent = (run: Spent, rest?: Spent) =>
  `${run.ms.toFixed(0)} ms, ${run.cpuMs.toFixed(0)} ms of CPU` +
  (rest ? `; without the slow pattern ${rest.ms.toFixed(0)} ms, ${rest.cpuMs.toFixed(0)} ms` : "");
const CUSTOM = "[CUSTOM_REDACTED]";
const ORDINARY = "\\bEMP-\\d{6}\\b";
const entry = (id: string, pattern: string, flags?: string) => ({
  id,
  name: id,
  type: "regex" as const,
  pattern,
  flags,
  enabled: true,
});

// Slow patterns, each with a text it is slow on: those a second reader found admitted by the
// gate, the period the probe cannot name, and an ordinary-looking address pattern that takes
// tens of seconds on a 200 KB base64 run.
const HOSTILE: Array<[string, string]> = [
  ["(?:a(?:b|b))+$", "ab".repeat(40) + "!"],
  ["(a\\.|a\\.)+$", "a.".repeat(40) + "!"],
  ["(?:a\\x62|a\\x62)+$", "ab".repeat(40) + "!"],
  ["(?:zq|zr|zs|zt|zu|zv|zw|zx)?(ab|ab)+$", "ab".repeat(40) + "!"],
  ["(?:a(?:b))+(?:a(?:b))+(?:a(?:b))+#", "ab".repeat(1500) + "!"],
  ["(?:z\\d|\\w1)+$", "z1".repeat(40) + "!"],
  ["[\\w.+-]+@corp\\.example\\.org", "QUJD".repeat(50000)],
];

// ── The save gate and the preview ────────────────────────────────────────────
const probeMs = piiProbeBudgetMs();
write(`INFO  the gate's budget on this computer now: ${probeMs.toFixed(0)} ms of CPU`);
for (const [pattern, text] of HOSTILE) {
  const gate = timed(() => compilePiiCustomPattern({ type: "regex", pattern }));
  check(
    `gate: ${pattern} is judged within the gate's budget`,
    withinBudget(gate, probeMs),
    `${"regex" in gate.value ? "admitted" : gate.value.reason}, ${spent(gate)}`
  );
  if (text.length > 8192) continue; // the preview takes at most 8 KB
  const preview = timed(() =>
    previewPiiCustomPattern({ type: "regex", pattern, sampleText: text })
  );
  check(
    `preview: ${pattern} on ${text.length} characters is stopped within the gate's and the run's budget`,
    preview.value.valid === false &&
      withinBudget(preview, probeMs + piiPatternBudgetMs(text.length)),
    `${preview.value.valid ? "ran" : preview.value.reason}, ${spent(preview)}`
  );
}
{
  const patterns = HOSTILE.map(([pattern], i) => entry(`s${i}`, pattern));
  const save = timed(() => updatePiiSettingsSchema.safeParse({ customPatterns: patterns }));
  check(
    `save: the whole list of ${HOSTILE.length} slow patterns is checked within one gate's budget each`,
    withinBudget(save, HOSTILE.length * probeMs),
    spent(save)
  );
}

// ── The response sanitizer, one text ─────────────────────────────────────────
sanitizePII("warm up"); // the first call opens the database for the feature flags
const ordinaryOnly = () => ({
  enabledTypes: null,
  customRules: compilePiiCustomRules([entry("ord", ORDINARY)]),
});
for (const [pattern, hostile] of HOSTILE) {
  const text = `id EMP-123456 ${hostile}`;
  const plain = ordinaryOnly();
  const rest = timed(() => sanitizePII(text, false, { rules: plain }));
  const rules = compilePiiCustomRules([entry("ord", ORDINARY), entry("slow", pattern)]);
  const config = { enabledTypes: null, customRules: rules };
  warnings.length = 0;
  calls = [];
  const first = timed(() => sanitizePII(text, false, { rules: config }));
  const states = getPiiPatternStates();
  check(
    `response: ${pattern} on ${text.length} characters is stopped within its budget, the ordinary pattern still masks`,
    withinBudget(first, piiPatternBudgetMs(text.length), rest, calls) &&
      rest.value.text.startsWith(`id ${CUSTOM} `) &&
      plain.customRules[0].off !== true &&
      first.value.text.startsWith(`id ${CUSTOM} `) &&
      rules[1].off === true &&
      rules[0].off !== true &&
      states.slow?.reason === "time_limit" &&
      states.ord === undefined,
    `${spent(first, rest)}, CPU/wall ${callShares()}`
  );
  const second = timed(() => sanitizePII(text, false, { rules: config }));
  const said = warnings.filter((line) => line.includes('"slow" (slow) is switched off'));
  check(
    `response: ${pattern} stays off, the next text is not held, the log says it once`,
    second.cpuMs < 100 && second.value.text.startsWith(`id ${CUSTOM} `) && said.length === 1,
    `${spent(second)}, ${said.length} log line`
  );
}

// ── The request masker and the log walk, a payload of many strings ───────────
{
  const [pattern, hostile] = HOSTILE[0];
  const messages = Array.from({ length: 300 }, (_, i) => ({
    role: i % 2 ? "assistant" : "user",
    content: [{ type: "text", text: `turn ${i} for EMP-${String(100000 + i)} and more words` }],
  }));
  messages.push({ role: "user", content: [{ type: "text", text: hostile }] });
  const body = { model: "m", messages };
  const guard = new PIIMaskerGuardrail({ enabled: true });
  setPiiSettings({ customPatterns: [entry("ord", ORDINARY)] });
  resetPiiRuleConfig();
  getPiiRuleConfig();
  const plainRequest = timed(() => guard.preCall(body, {} as never));
  const plainOut = JSON.stringify((await plainRequest.value).modifiedPayload);
  setPiiSettings({ customPatterns: [entry("ord", ORDINARY), entry("slow", pattern)] });
  resetPiiRuleConfig();
  getPiiRuleConfig(); // compiled before the count: the compile has its own bounded calls
  boundedCalls = 0;
  calls = [];
  const masked = timed(() => guard.preCall(body, {} as never));
  const result = await masked.value;
  const out = JSON.stringify(result.modifiedPayload);
  const rules = getPiiRuleConfig().customRules;
  const payloadMs = piiPatternBudgetMs(JSON.stringify(body).length);
  check(
    `request: a payload of 301 strings with ${pattern} completes within its budget, 300 ordinary matches masked`,
    withinBudget(masked, payloadMs, plainRequest, calls) &&
      (plainOut.match(/\[CUSTOM_REDACTED\]/g) ?? []).length === 300 &&
      (out.match(/\[CUSTOM_REDACTED\]/g) ?? []).length === 300 &&
      rules[1].off === true &&
      getPiiPatternStates().slow?.reason === "time_limit",
    spent(masked, plainRequest)
  );
  // one call when the thread has its CPU; a try a slow computer cut short adds one or two
  check(
    "request: the patterns ran in one bounded call for the whole payload, not one per string",
    oneCallOrRetriesOfCutTries(),
    `${boundedCalls} bounded calls, CPU/wall ${callShares()}`
  );

  // a built-in rule and the owner's pattern both match in every message: the texts the mail rule
  // changed are scanned in the same call, not in one call per message
  setPiiSettings({ customPatterns: [entry("ord", ORDINARY)] });
  resetPiiRuleConfig();
  getPiiRuleConfig();
  const both = {
    model: "m",
    messages: Array.from({ length: 300 }, (_, i) => ({
      role: i % 2 ? "assistant" : "user",
      content: `turn ${i}: mail ann${i}@example.com about EMP-${100000 + i}`,
    })),
  };
  boundedCalls = 0;
  calls = [];
  const bothOut = JSON.stringify((await guard.preCall(both, {} as never)).modifiedPayload);
  check(
    "request: a mail and an id in each of 300 messages are masked in one bounded call",
    oneCallOrRetriesOfCutTries() &&
      (bothOut.match(/\[CUSTOM_REDACTED\]/g) ?? []).length === 300 &&
      (bothOut.match(/\[EMAIL_REDACTED\]/g) ?? []).length === 300 &&
      !/EMP-1\d{5}|@example\.com/.test(bothOut),
    `${boundedCalls} bounded calls, CPU/wall ${callShares()}`
  );

  const plainLog = timed(() => sanitizePayloadPII(body));
  setPiiSettings({ customPatterns: [entry("ord", ORDINARY), entry("slow", pattern)] });
  resetPiiRuleConfig();
  getPiiRuleConfig();
  boundedCalls = 0;
  calls = [];
  const logged = timed(() => sanitizePayloadPII(body));
  check(
    "log walk: the same payload completes within the budget, in one bounded call",
    withinBudget(logged, payloadMs, plainLog, calls) &&
      oneCallOrRetriesOfCutTries() &&
      (JSON.stringify(plainLog.value).match(/\[CUSTOM_REDACTED\]/g) ?? []).length === 300 &&
      (JSON.stringify(logged.value).match(/\[CUSTOM_REDACTED\]/g) ?? []).length === 300,
    `${spent(logged, plainLog)}, ${boundedCalls} bounded calls, CPU/wall ${callShares()}`
  );

  // a save compiles the patterns anew: the stopped one runs again
  resetPiiRuleConfig();
  const fresh = getPiiRuleConfig().customRules;
  check(
    "settings: after a save the stopped pattern is on again and no longer listed",
    fresh[1].off !== true && getPiiPatternStates().slow === undefined
  );
}

// ── Grouped runs: one call, each pattern judged on its own budget ─────────────
{
  // a pattern after a slow one still runs, masks and stays on
  const rules = compilePiiCustomRules([entry("slow", HOSTILE[0][0]), entry("ord", ORDINARY)]);
  const text = `id EMP-123456 ${HOSTILE[0][1]}`;
  boundedCalls = 0;
  calls = [];
  const run = timed(() =>
    sanitizePII(text, false, { rules: { enabledTypes: null, customRules: rules } })
  );
  check(
    "grouped: a pattern after a slow one is not stopped with it: it masks and stays on",
    rules[0].off === true &&
      rules[1].off !== true &&
      run.value.text.startsWith(`id ${CUSTOM} `) &&
      withinBudget(run, piiPatternBudgetMs(text.length), NOTHING, calls) &&
      boundedCalls >= 2,
    `${spent(run)}, ${boundedCalls} bounded calls, CPU/wall ${callShares()}`
  );

  // three ordinary patterns on one text: one bounded call (built-in rules left out here)
  const three = compilePiiCustomRules([
    entry("a", ORDINARY),
    entry("b", "[A-Z]{2}\\d{7}"),
    entry("c", "(?:password|passwd|pwd)\\s*[:=]\\s*\\S+", "i"),
  ]);
  const sample = "id EMP-123456, passport AB1234567, pwd=hunter22 and more words";
  const none = new Set<string>();
  boundedCalls = 0;
  const answer = sanitizePII(sample, false, { rules: { enabledTypes: none, customRules: three } });
  const answerCalls = boundedCalls;
  boundedCalls = 0;
  const request = processPII(sample, true, { enabledTypes: none, customRules: three });
  check(
    "grouped: three ordinary patterns on one answer text make one bounded call",
    answerCalls === 1 &&
      answer.text === `id ${CUSTOM}, passport ${CUSTOM}, ${CUSTOM} and more words`,
    `${answerCalls} bounded calls`
  );
  // the request masker finds the matches of all of them in one call; a rule after one that
  // replaced text scans the text so far again (as the earlier code's replace did)
  check(
    "grouped: the request masker gives the same text",
    request.text === answer.text,
    `${boundedCalls} bounded calls`
  );

  // honest patterns that each take a good part of the time: none is switched off for the time
  // the ones before it in the same call used (each is run again first in a new call instead)
  const QUAD = "[a-z]+;|EMP-\\d{6}"; // quadratic on a long run of letters, with an id at the end
  const quadText = (n: number) => `${"a".repeat(n)} mail x@y.io id EMP-123456`;
  const soloMs = (n: number) => {
    const regex = new RegExp(QUAD, "g");
    const text = quadText(n);
    return Math.min(...[0, 1].map(() => timed(() => text.match(regex)).cpuMs));
  };
  const lengthFor = (targetMs: number) => {
    let n = 2000;
    for (let i = 0; i < 8; i++) {
      const ms = soloMs(n);
      if (ms > targetMs * 0.8 && ms < targetMs * 1.25) break;
      n = Math.min(
        200_000,
        Math.max(200, Math.round(n * Math.sqrt(targetMs / Math.max(ms, 0.05))))
      );
    }
    return n;
  };
  const n30 = lengthFor(30);
  const six = compilePiiCustomRules(Array.from({ length: 6 }, (_, i) => entry(`q${i}`, QUAD)));
  const quad = quadText(n30);
  const alone = six.reduce((sum, rule) => sum + timed(() => quad.match(rule.regex)).cpuMs, 0);
  boundedCalls = 0;
  const spans = piiPatternSpans(six, quad);
  const idAt = quad.indexOf("EMP-");
  check(
    "grouped: six patterns of about 30 ms each on one text: none switched off, all find the id",
    six.every((rule) => !rule.off) &&
      spans.every((s) => s.length === 2 && s[0] === idAt) &&
      (alone < 130 || boundedCalls >= 2),
    `${alone.toFixed(0)} ms of CPU alone in total, ${boundedCalls} bounded calls`
  );

  // inside a payload walk, a text that a built-in rule changed (the mail) is scanned again under
  // a budget of its own: a whole budget for its characters, whatever the scan of the text before
  // the change used. A pattern that takes about 70 ms on each would be switched off if the two
  // shared one budget.
  const one = compilePiiCustomRules([entry("q", QUAD)]);
  const changed = quadText(lengthFor(70));
  limits = [];
  boundedCalls = 0;
  const masked = runPiiPatternBatch(one, () =>
    processPII(changed, true, { enabledTypes: null, customRules: one })
  );
  check(
    "batch: the rescan of a text a built-in rule changed gets a whole budget of its own",
    limits.every((ms) => ms >= piiPatternBudgetMs(changed.length)) &&
      one[0].off !== true &&
      masked.text.endsWith(`mail [EMAIL_REDACTED] id ${CUSTOM}`),
    `${boundedCalls} bounded calls, limits ${limits.join(", ")} ms`
  );
}

// ── Ordinary patterns mask as before ─────────────────────────────────────────
{
  const ordinary = [
    ORDINARY,
    "[A-Z]{2}\\d{7}",
    "(?:foo|bar)-\\d+",
    "\\d{3}-\\d{2}",
    "(?=b)",
    "eyJ[\\w-]+\\.[\\w-]+\\.[\\w-]+",
  ];
  const texts = [
    "id EMP-123456 and EMP-1, AB1234567, foo-12 bar-3 baz-4",
    "ssn 123-45-6789 and mail a.b@example.com, abba bob",
    "token eyJhbGc.eyJzdWI.sig and 555-123-4567",
    "nothing here at all",
    "\u200bEMP-\u200b654321 hidden, EMP-654321 plain",
  ];
  const rules = compilePiiCustomRules(ordinary.map((p, i) => entry(`o${i}`, p)));
  check("ordinary: every pattern compiles for use", rules.length === ordinary.length);
  // the spans are the matches String.prototype.match finds, empty ones included
  let sameMatches = true;
  for (const text of texts) {
    const spans = piiPatternSpans(rules, text);
    rules.forEach((rule, i) => {
      const expected = text.match(rule.regex) ?? [];
      const got: string[] = [];
      for (let k = 0; k < spans[i].length; k += 2)
        got.push(text.slice(spans[i][k], spans[i][k + 1]));
      if (JSON.stringify(got) !== JSON.stringify(expected)) sameMatches = false;
    });
  }
  check("ordinary: the bounded run finds exactly what match finds", sameMatches);

  // the request side, against the earlier code's steps: built-ins, then per rule a count on the
  // original text and a replace on the text so far
  let sameRequest = true;
  for (const text of texts) {
    const builtins = processPII(text, true);
    let expected = builtins.text;
    const detections = [...builtins.detections];
    for (const rule of rules) {
      const found = text.match(rule.regex);
      if (found && found.length > 0) {
        detections.push({ type: rule.name, count: found.length });
        expected = expected.replace(rule.regex, CUSTOM);
      }
    }
    const got = processPII(text, true, { enabledTypes: null, customRules: rules });
    if (got.text !== expected || JSON.stringify(got.detections) !== JSON.stringify(detections)) {
      sameRequest = false;
      write(`  differs: ${JSON.stringify(text)} -> ${JSON.stringify(got.text)}`);
    }
  }
  check("ordinary: the request masker gives what it gave before", sameRequest);

  // the response side: what sanitizePII gave before (read on the earlier code)
  const one = compilePiiCustomRules([entry("emp", ORDINARY), entry("ssnpart", "\\d{3}-\\d{2}")]);
  const config = { enabledTypes: null, customRules: one };
  const cases: Array<[string, string]> = [
    ["id EMP-123456 and EMP-1", `id ${CUSTOM} and EMP-1`],
    ["mail a@b.co and EMP-654321", `mail [EMAIL_REDACTED] and ${CUSTOM}`],
    ["ssn 123-45-6789 ok", "ssn [SSN_REDACTED] ok"],
    ["code 12-345 and 123-45", `code 12-345 and ${CUSTOM}`],
    ["\u200bEMP-\u200b654321 x", `\u200b${CUSTOM} x`],
  ];
  for (const [input, expected] of cases) {
    const got = sanitizePII(input, false, { rules: config }).text;
    check(`ordinary: response ${JSON.stringify(input)}`, got === expected, got);
  }
  check(
    "ordinary: no pattern was switched off",
    rules.every((r) => !r.off) && one.every((r) => !r.off)
  );
}

// ── No pattern saved: no bounded call, the earlier path ──────────────────────
{
  setPiiSettings({ customPatterns: [] });
  resetPiiRuleConfig();
  boundedCalls = 0;
  const guard = new PIIMaskerGuardrail({ enabled: true });
  const body = {
    model: "m",
    messages: [{ role: "user", content: "mail a@b.co, id EMP-123456, call 555-123-4567" }],
  };
  const masked = await guard.preCall(body, {} as never);
  const answer = await guard.postCall(
    { choices: [{ message: { role: "assistant", content: "write to x@y.io" } }] },
    {} as never
  );
  const logged = sanitizePayloadPII(body);
  const plain = sanitizePII("write to x@y.io EMP-123456");
  const request = processPII("id EMP-123456 a@b.co", true);
  check(
    "no pattern: masker, response, log walk and both sanitizers make no bounded call",
    boundedCalls === 0,
    `${boundedCalls} bounded calls`
  );
  check(
    "no pattern: the results are the built-in ones",
    JSON.stringify(masked.modifiedPayload).includes("[EMAIL_REDACTED]") &&
      JSON.stringify(masked.modifiedPayload).includes("EMP-123456") &&
      JSON.stringify(answer.modifiedResponse).includes("[EMAIL_REDACTED]") &&
      JSON.stringify(logged).includes("[EMAIL_REDACTED]") &&
      plain.text === "write to [EMAIL_REDACTED] EMP-123456" &&
      request.text === "id EMP-123456 [EMAIL_REDACTED]"
  );
}

// ── What a few ordinary patterns add to a request (numbers, not a pass mark) ──
{
  const messages = Array.from({ length: 400 }, (_, i) => ({
    role: i % 2 ? "assistant" : "user",
    content: [
      { type: "text", text: `turn ${i}: please look at file src/app/page${i}.tsx and fix it` },
      { type: "text", text: "const x = await fetch(url); return x.json(); ".repeat(8) },
    ],
  }));
  const body = { model: "m", system: "You are a coding assistant.", messages };
  const guard = new PIIMaskerGuardrail({ enabled: true });
  const run = async () => {
    const start = performance.now();
    await guard.preCall(body, {} as never);
    sanitizePayloadPII(body);
    return performance.now() - start;
  };
  const median = async (rounds: number) => {
    const times: number[] = [];
    for (let i = 0; i < rounds; i++) times.push(await run());
    return times.sort((a, b) => a - b)[Math.floor(rounds / 2)];
  };
  setPiiSettings({ customPatterns: [] });
  resetPiiRuleConfig();
  await median(5);
  const none = await median(15);
  setPiiSettings({
    customPatterns: [
      entry("a", ORDINARY),
      entry("b", "[A-Z]{2}\\d{7}"),
      entry("c", "(?:password|passwd|pwd)\\s*[:=]\\s*\\S+", "i"),
    ],
  });
  resetPiiRuleConfig();
  await median(5);
  const three = await median(15);
  const chars = JSON.stringify(body).length;
  check(
    `cost: a request of 801 strings (${(chars / 1024).toFixed(0)} KB), masker and log walk`,
    getPiiRuleConfig().customRules.every((r) => !r.off),
    `no pattern ${none.toFixed(2)} ms, 3 ordinary patterns ${three.toFixed(2)} ms, added ${(three - none).toFixed(2)} ms`
  );
}

write(failed ? `${failed} failed` : "all passed");
process.exit(failed ? 1 : 0);
