// The ChatGPT Web prompt token count (open-sse/vendor/codex-chatgpt-web/lib/token-estimate.ts)
// counts with the gateway's own counter (src/shared/utils/tiktokenCounter.ts, o200k_base) and
// never under-counts: it decides whether a prompt fits, and dense text (base64, hex, minified
// JSON) has far more tokens per character than prose. The exact o200k count is the reference.
// It stays fast on input the encoder is slow on (long runs of one character class). Run from
// the repository root:
//   sh tests/checks/run.sh check-osse-core-chatgpt-web-tokens.mts
import { getEncoding } from "js-tiktoken";
import { estimateTokens } from "../../open-sse/vendor/codex-chatgpt-web/lib/token-estimate.ts";

let failed = 0;
const check = (name: string, ok: boolean, detail = "") => {
  if (!ok) failed++;
  process.stdout.write(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}\n`);
};

const o200k = getEncoding("o200k_base");
const exact = (text: string) => o200k.encode(text).length;

// Random samples come from a seeded generator and are repeated, so a pass is not luck of one draw.
const ROUNDS = 50;
function seededBytes(seed: number) {
  let state = seed >>> 0;
  return (length: number) => {
    const bytes = Buffer.alloc(length);
    for (let i = 0; i < length; i++) {
      state = (state + 0x6d2b79f5) >>> 0;
      let t = state;
      t = Math.imul(t ^ (t >>> 15), t | 1);
      t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
      bytes[i] = (t ^ (t >>> 14)) & 0xff;
    }
    return bytes;
  };
}

const fixed: Array<[string, string]> = [
  ["prose", "The gateway counts every token of the prompt before it is sent. ".repeat(400)],
  ["code", "function f(a, b) {\n  return a.map((x) => x * b).filter(Boolean);\n}\n".repeat(300)],
  ["CJK", "这是一个测试句子，用来计算令牌数量。".repeat(600)],
  ["emoji", "😀🚀✨ ok ".repeat(900)],
  ["Devanagari", "यह एक परीक्षण वाक्य है। ".repeat(500)],
  ["indented code", `${" ".repeat(48)}value = compute(1, 2)\n`.repeat(200)],
];
const randomKinds: Array<[string, (bytes: (n: number) => Buffer) => string]> = [
  ["random base64", (bytes) => bytes(30_000).toString("base64")],
  ["hex", (bytes) => bytes(15_000).toString("hex")],
  [
    "minified JSON",
    (bytes) =>
      JSON.stringify(
        Array.from({ length: 800 }, (_, i) => ({ id: i, k: bytes(4).toString("hex"), v: [i] }))
      ),
  ],
  [
    "image data URI in text",
    (bytes) => `see data:image/png;base64,${bytes(9_000).toString("base64")} end`,
  ],
];

const within = (want: number, got: number) => got >= want && got <= Math.ceil(want * 1.25);
for (const [name, text] of fixed) {
  const want = exact(text);
  const got = estimateTokens(text);
  check(
    `${name}: never fewer than the exact count, at most 25 % more`,
    within(want, got),
    `exact ${want}, counted ${got}`
  );
}
for (const [kind, [name, make]] of randomKinds.entries()) {
  let bad = 0;
  let firstBad = "";
  for (let round = 0; round < ROUNDS; round++) {
    const text = make(seededBytes(1_000 * (kind + 1) + round));
    const want = exact(text);
    const got = estimateTokens(text);
    if (!within(want, got)) {
      bad++;
      firstBad ||= `round ${round}: exact ${want}, counted ${got}`;
    }
  }
  check(
    `${name}, ${ROUNDS} seeded rounds: never fewer than the exact count, at most 25 % more`,
    bad === 0,
    bad ? `${bad} off, first ${firstBad}` : ""
  );
}

check("empty text: 0", estimateTokens("") === 0);
check("one word: its exact count", estimateTokens("hello") === exact("hello"));
check(
  "a surrogate pair at a slice edge stays whole",
  estimateTokens("a".repeat(31) + "😀".repeat(40)) >= exact("a".repeat(31) + "😀".repeat(40))
);

// Input the encoder is quadratic on: one long run of a single character class.
for (const [name, text] of [
  ["200,000 spaces", " ".repeat(200_000)],
  ["200,000 letters", "a".repeat(200_000)],
  ["200,000 punctuation marks", "!".repeat(200_000)],
] as const) {
  const started = performance.now();
  const got = estimateTokens(text);
  const ms = performance.now() - started;
  // The exact encoder itself would take minutes here, so only the time and a sane count are checked.
  check(
    `${name}: counted in under 3 s`,
    ms < 3_000 && got > 0 && got <= text.length,
    `${Math.round(ms)} ms, ${got} tokens`
  );
}

const big = "The gateway counts every token. ".repeat(40_000);
const started = performance.now();
const bigCount = estimateTokens(big);
const bigMs = performance.now() - started;
check(
  "1.3 MB of prose: counted in under 3 s, never below the exact count",
  bigMs < 3_000 && bigCount >= exact(big),
  `${Math.round(bigMs)} ms`
);

if (failed) process.exitCode = 1;
