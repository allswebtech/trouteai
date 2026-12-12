// The owner's PII patterns run under a hard time budget wherever they meet text: the request
// masker, the response sanitizer, the log payload walk, the save gate and the preview. A
// pattern that is slow on some text (the gate's probe does not find them all) is stopped in the
// middle of its search when its budget is up; the request completes, the pattern is switched
// off, the log says so once and the settings show it. Ordinary patterns mask as before, and
// with no pattern saved no bounded call is made at all.
//   DATA_DIR=$(mktemp -d) npx tsx --tsconfig tsconfig.json tests/checks/check-pii-pattern-budget.mts
import vm from "node:vm";

process.env.PII_RESPONSE_SANITIZATION = "true";
process.env.PII_RESPONSE_SANITIZATION_MODE = "redact";
process.env.PII_REDACTION_ENABLED = "true";

const write = (line: string) => process.stdout.write(line + "\n");
const warnings: string[] = [];
for (const k of ["log", "info", "debug", "error"] as const) console[k] = () => {};
console.warn = (...args: unknown[]) => void warnings.push(args.map(String).join(" "));

// every bounded run is one vm call: count them
let boundedCalls = 0;
const realRunInContext = vm.Script.prototype.runInContext;
vm.Script.prototype.runInContext = function (...args: Parameters<typeof realRunInContext>) {
  boundedCalls++;
  return realRunInContext.apply(this, args);
};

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
const { getPiiPatternStates, piiPatternBudgetMs, piiPatternSpans } =
  await import("../../src/shared/utils/piiPatternBudget.ts");

let failed = 0;
const check = (name: string, ok: boolean, detail = "") => {
  if (!ok) failed++;
  write(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`);
};
const timed = <T,>(fn: () => T) => {
  const start = performance.now();
  const value = fn();
  return { value, ms: performance.now() - start };
};
// room for a busy test computer on top of the budget
const SLACK_MS = 250;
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
for (const [pattern, text] of HOSTILE) {
  const gate = timed(() => compilePiiCustomPattern({ type: "regex", pattern }));
  check(
    `gate: ${pattern} is judged in under ${100 + SLACK_MS} ms`,
    gate.ms < 100 + SLACK_MS,
    `${"regex" in gate.value ? "admitted" : gate.value.reason}, ${gate.ms.toFixed(0)} ms`
  );
  if (text.length > 8192) continue; // the preview takes at most 8 KB
  const preview = timed(() =>
    previewPiiCustomPattern({ type: "regex", pattern, sampleText: text })
  );
  const bound = 100 + piiPatternBudgetMs(text.length) + SLACK_MS;
  check(
    `preview: ${pattern} on ${text.length} characters is stopped in under ${bound.toFixed(0)} ms`,
    preview.value.valid === false && preview.ms < bound,
    `${preview.value.valid ? "ran" : preview.value.reason}, ${preview.ms.toFixed(0)} ms`
  );
}
{
  const patterns = HOSTILE.map(([pattern], i) => entry(`s${i}`, pattern));
  const save = timed(() => updatePiiSettingsSchema.safeParse({ customPatterns: patterns }));
  const bound = HOSTILE.length * 100 + SLACK_MS;
  check(
    `save: the whole list of ${HOSTILE.length} slow patterns is checked in under ${bound} ms`,
    save.ms < bound,
    `${save.ms.toFixed(0)} ms`
  );
}

// ── The response sanitizer, one text ─────────────────────────────────────────
sanitizePII("warm up"); // the first call opens the database for the feature flags
for (const [pattern, hostile] of HOSTILE) {
  const rules = compilePiiCustomRules([entry("ord", ORDINARY), entry("slow", pattern)]);
  const config = { enabledTypes: null, customRules: rules };
  const text = `id EMP-123456 ${hostile}`;
  warnings.length = 0;
  const first = timed(() => sanitizePII(text, false, { rules: config }));
  const bound = piiPatternBudgetMs(text.length) + SLACK_MS;
  const states = getPiiPatternStates();
  check(
    `response: ${pattern} on ${text.length} characters is stopped in under ${bound.toFixed(0)} ms, the ordinary pattern still masks`,
    first.ms < bound &&
      first.value.text.startsWith(`id ${CUSTOM} `) &&
      rules[1].off === true &&
      rules[0].off !== true &&
      states.slow?.reason === "time_limit" &&
      states.ord === undefined,
    `${first.ms.toFixed(0)} ms`
  );
  const second = timed(() => sanitizePII(text, false, { rules: config }));
  const said = warnings.filter((line) => line.includes('"slow" (slow) is switched off'));
  check(
    `response: ${pattern} stays off, the next text is not held, the log says it once`,
    second.ms < 100 && second.value.text.startsWith(`id ${CUSTOM} `) && said.length === 1,
    `${second.ms.toFixed(1)} ms, ${said.length} log line`
  );
}

// ── The request masker and the log walk, a payload of many strings ───────────
{
  const [pattern, hostile] = HOSTILE[0];
  setPiiSettings({ customPatterns: [entry("ord", ORDINARY), entry("slow", pattern)] });
  resetPiiRuleConfig();
  const messages = Array.from({ length: 300 }, (_, i) => ({
    role: i % 2 ? "assistant" : "user",
    content: [{ type: "text", text: `turn ${i} for EMP-${String(100000 + i)} and more words` }],
  }));
  messages.push({ role: "user", content: [{ type: "text", text: hostile }] });
  const body = { model: "m", messages };
  const guard = new PIIMaskerGuardrail({ enabled: true });
  getPiiRuleConfig(); // compiled before the count: the compile has its own bounded calls
  boundedCalls = 0;
  const masked = timed(() => guard.preCall(body, {} as never));
  const result = await masked.value;
  const out = JSON.stringify(result.modifiedPayload);
  const rules = getPiiRuleConfig().customRules;
  check(
    `request: a payload of 301 strings with ${pattern} completes in under ${(100 + SLACK_MS).toFixed(0)} ms, 300 ordinary matches masked`,
    masked.ms < 100 + SLACK_MS &&
      (out.match(/\[CUSTOM_REDACTED\]/g) ?? []).length === 300 &&
      rules[1].off === true &&
      getPiiPatternStates().slow?.reason === "time_limit",
    `${masked.ms.toFixed(0)} ms`
  );
  check(
    "request: the patterns ran once each for the whole payload, not once per string",
    boundedCalls === 2,
    `${boundedCalls} bounded calls`
  );

  setPiiSettings({ customPatterns: [entry("ord", ORDINARY), entry("slow", pattern)] });
  resetPiiRuleConfig();
  getPiiRuleConfig();
  boundedCalls = 0;
  const logged = timed(() => sanitizePayloadPII(body));
  check(
    "log walk: the same payload completes within the budget, patterns ran once each",
    logged.ms < 100 + SLACK_MS &&
      boundedCalls === 2 &&
      (JSON.stringify(logged.value).match(/\[CUSTOM_REDACTED\]/g) ?? []).length === 300,
    `${logged.ms.toFixed(0)} ms, ${boundedCalls} bounded calls`
  );

  // a save compiles the patterns anew: the stopped one runs again
  resetPiiRuleConfig();
  const fresh = getPiiRuleConfig().customRules;
  check(
    "settings: after a save the stopped pattern is on again and no longer listed",
    fresh[1].off !== true && getPiiPatternStates().slow === undefined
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
