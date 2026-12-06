// A model-to-combo mapping pattern with two or more `*` no longer stalls the server on a long
// model name. Every chat request matches its model name against the owner's enabled mappings
// (resolveComboForModel); the pattern became `^.*opus.*$`, whose failing match takes time that
// grows with the square of the name, and a client chooses the name. The patterns match exactly
// what they matched before (compared with the earlier code on random patterns and texts).
//   DATA_DIR=$(mktemp -d) npx tsx --tsconfig tsconfig.json tests/checks/check-w2-glob-linear.mts
import { globToRegex } from "../../src/shared/utils/globPattern.ts";
import { createCombo } from "../../src/lib/db/combos.ts";
import {
  createModelComboMapping,
  resolveComboForModel,
} from "../../src/lib/db/modelComboMappings.ts";

const write = (line: string) => process.stdout.write(line + "\n");
for (const k of ["log", "info", "warn", "debug", "error"] as const) console[k] = () => {};
let fetches = 0;
globalThis.fetch = (async () => {
  fetches++;
  throw new Error("no network in this check");
}) as typeof fetch;
let failed = 0;
const check = (name: string, ok: boolean, detail = "") => {
  if (!ok) failed++;
  write(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`);
};

// the builder as it was before the mend
function oldGlobToRegex(pattern: string): RegExp {
  const escaped = pattern
    .replace(/[.+^${}()|[\]\\]/g, "\\$&")
    .replace(/\*/g, ".*")
    .replace(/\?/g, ".");
  return new RegExp(`^${escaped}$`, "i");
}

// 1. the real path: an owner mapping and a long model name from a client
const combo = await createCombo({ name: "shop-opus", models: ["alpha/model-x"] });
await createModelComboMapping({ pattern: "*opus*", comboId: combo.id as string, priority: 1 });
await createModelComboMapping({ pattern: "*-*-mini", comboId: combo.id as string, priority: 0 });

const hit = await resolveComboForModel("claude-opus-4");
check("an ordinary model name still finds its combo", hit?.name === "shop-opus", String(hit?.name));
const miss = await resolveComboForModel("gpt-4o");
check("a model name that matches no pattern finds none", miss === null);

const LIMIT_MS = 300;
const timedResolve = async (model: string) => {
  const t0 = performance.now();
  await resolveComboForModel(model);
  return Math.round(performance.now() - t0);
};
const wordRun = await timedResolve("opus".repeat(16000) + "\n");
check(`a 64 KB model name is matched in under ${LIMIT_MS} ms`, wordRun < LIMIT_MS, `${wordRun} ms`);
const dashRun = await timedResolve("-".repeat(32000) + "\nx");
check(
  `a 32 KB run of dashes is matched in under ${LIMIT_MS} ms`,
  dashRun < LIMIT_MS,
  `${dashRun} ms`
);

// 2. same answers as the earlier code
const fixed: Array<[string, string]> = [
  ["claude-*", "claude-sonnet-4"],
  ["*opus*", "CLAUDE-OPUS-4"],
  ["gpt-*-mini", "gpt-4o-mini"],
  ["gpt-*-mini", "gpt-4o-mini-x"],
  ["*a*a", "a"],
  ["*a*a", "aa"],
  ["a*b*c", "abc"],
  ["a*b*c", "acb"],
  ["**", ""],
  ["*.*", "a.b"],
  ["*.*", "ab"],
  ["?*?", "ab"],
  ["*\n*", "a\nb"],
  ["*a*", "x\na"],
  ["openai/*", "openai/gpt-4o"],
  ["*(x)*", "a(x)b"],
];
let fixedSame = 0;
for (const [pattern, text] of fixed) {
  if (oldGlobToRegex(pattern).test(text) === globToRegex(pattern).test(text)) fixedSame++;
  else write(`  differs: ${JSON.stringify(pattern)} on ${JSON.stringify(text)}`);
}
check(
  `${fixed.length} hand-made cases match as before`,
  fixedSame === fixed.length,
  `${fixedSame} same`
);

let seed = 7;
const rand = (n: number) => {
  seed = (seed * 1103515245 + 12345) % 2147483648;
  return seed % n;
};
const PATTERN_CHARS = ["a", "b", "A", "-", ".", "*", "*", "?", "\n"];
const TEXT_CHARS = ["a", "b", "A", "B", "-", ".", "\n", "x"];
const draw = (chars: string[], max: number) =>
  Array.from({ length: rand(max + 1) }, () => chars[rand(chars.length)]).join("");
let same = 0;
let matches = 0;
const CASES = 40000;
for (let i = 0; i < CASES; i++) {
  const pattern = draw(PATTERN_CHARS, 8);
  const text = draw(TEXT_CHARS, 12);
  const before = oldGlobToRegex(pattern).test(text);
  const after = globToRegex(pattern).test(text);
  if (before) matches++;
  if (before === after) same++;
  else if (same + 5 > i) write(`  differs: ${JSON.stringify(pattern)} on ${JSON.stringify(text)}`);
}
check(
  `${CASES} random patterns and texts match as before`,
  same === CASES,
  `${same} same, ${matches} of them matches`
);
check("the result is still a regular expression", globToRegex("a*b*c") instanceof RegExp);
check("no request left the process", fetches === 0, `${fetches}`);

if (failed) process.exitCode = 1;
