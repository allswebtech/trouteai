// A provider's 429 answer is scanned for "quota exhausted" words in linear time, with the same
// result as the old expressions (`/quota.*exceed/i` and the like took quadratic time on a long
// line, about 8 s for a 200 000-character answer, with the whole server stalled meanwhile).
// Run from the repository root:
//   DATA_DIR=$(mktemp -d) npx tsx --tsconfig tsconfig.json tests/checks/check-w2-quota-text.mts
const { looksLikeQuotaExhausted, classify429FromError } =
  await import("../../src/shared/utils/classify429.ts");

let failed = 0;
const check = (name: string, ok: boolean, detail = "") => {
  if (!ok) failed++;
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`);
};

// The old list, written out.
const OLD: RegExp[] = [
  /daily.*limit/i,
  /daily.*quota/i,
  /per.?day.*limit/i,
  /monthly.*limit/i,
  /monthly.*quota/i,
  /per.?month.*limit/i,
  /quota.*exceed/i,
  /exceed.*quota/i,
  /insufficient.*quota/i,
  /billing.*cap/i,
  /credit.*exhaust/i,
  /out of credits/i,
  /hard.?limit/i,
  /plan.*limit/i,
  /individual quota reached/i,
  /enable overages/i,
  /INSUFFICIENT_G1_CREDITS_BALANCE/i,
  /resource has been exhausted.*reset after/i,
  /daily free allocation/i,
];
const old = (text: string) => OLD.some((re) => re.test(text));

let seed = 11;
const rand = (n: number) => {
  seed = (seed * 1103515245 + 12345) % 2147483648;
  return seed % n;
};
const parts = [
  "daily",
  "Daily ",
  "monthly",
  "per",
  "day",
  "month",
  "perXday",
  "per-month",
  "quota",
  "QUOTA",
  "exceed",
  "insufficient",
  "billing",
  "cap",
  "credit",
  "exhaust",
  "plan",
  "limit",
  "Limit",
  "hard",
  "hard limit",
  "resource has been exhausted",
  "reset after",
  "out of credits",
  " ",
  "\n",
  "\r",
  "\u2028",
  "\u2029",
  "x",
  "é",
  "😀",
];
const texts = [
  "",
  "Rate limit reached for requests",
  "You exceeded your current quota, please check your plan and billing details.",
  "Daily request limit reached",
  "daily\nlimit",
  "quota\r\nexceeded",
  "Resource has been exhausted (e.g. check quota). Please reset after 24h.",
  "you have used up your daily free allocation of 10,000 neurons",
  ...Array.from({ length: 60000 }, () =>
    Array.from({ length: 1 + rand(9) }, () => parts[rand(parts.length)]).join("")
  ),
];
const diff = texts.find((text) => looksLikeQuotaExhausted(text) !== old(text));
check(
  `same result as the old expressions on ${texts.length} texts`,
  diff === undefined,
  diff === undefined ? "" : JSON.stringify(diff)
);
check(
  "an object body is scanned as JSON",
  looksLikeQuotaExhausted({ error: { message: "Monthly quota used up" } }) === true &&
    looksLikeQuotaExhausted({ error: { message: "slow down" } }) === false
);

const timed = (label: string, run: () => unknown) => {
  const start = performance.now();
  const result = run();
  const ms = performance.now() - start;
  check(`${label} under 250 ms`, ms < 250, `${ms.toFixed(1)} ms, result ${String(result)}`);
};
for (const word of ["quota", "daily", "plan", "credit", "billing", "insufficient", "exceed"]) {
  const body = word.repeat(Math.ceil(200000 / word.length));
  timed(`a 429 answer of ${body.length} characters of "${word}"`, () =>
    looksLikeQuotaExhausted(body)
  );
}
const longHead = "resource has been exhausted ".repeat(8000);
timed(`a 429 answer of ${longHead.length} characters of a long head`, () =>
  looksLikeQuotaExhausted(longHead)
);
// The 10 MB answer is judged by how its scan grows against the same scan on a tenth of the text,
// in CPU time of this thread: a linear scan grows about 10 times, a quadratic one about 100 times.
// A bare time limit failed on a busy computer, where both runs slow down alike. Each size takes
// its fastest of three runs.
const cpuMs = () => {
  const used = process.threadCpuUsage ? process.threadCpuUsage() : process.cpuUsage();
  return (used.user + used.system) / 1000;
};
const fastest = (run: () => unknown) => {
  let best = Infinity;
  for (let i = 0; i < 3; i++) {
    const start = cpuMs();
    run();
    best = Math.min(best, cpuMs() - start);
  }
  return best;
};
const GROWTH_LIMIT = 30;
const growth = (scan: (text: string) => unknown, text: (size: number) => string, size: number) => {
  const small = text(size / 10);
  const large = text(size);
  scan(small);
  const smallMs = fastest(() => scan(small));
  const largeMs = fastest(() => scan(large));
  const ratio = largeMs / Math.max(smallMs, 0.05);
  const detail = `${largeMs.toFixed(1)} ms against ${smallMs.toFixed(1)} ms, ${ratio.toFixed(1)} times`;
  return { ok: ratio < GROWTH_LIMIT, detail };
};
const tailAtEnd = (size: number) =>
  "a".repeat(size / 2) + "quota" + "b".repeat(size / 2) + "exceed";
const tenMb = growth(looksLikeQuotaExhausted, tailAtEnd, 1e7);
check(
  `a 10 MB answer with the tail at its end grows less than ${GROWTH_LIMIT} times against 1 MB`,
  tenMb.ok && looksLikeQuotaExhausted(tailAtEnd(1e7)) === true,
  tenMb.detail
);
// The judge itself: one of the old quadratic expressions on 20 000 against 2 000 characters.
const quadratic = growth(
  (text) => /quota.*exceed/i.test(text),
  (size) => "quota".repeat(size / 5),
  2e4
);
check("the growth judge fails a quadratic scan", !quadratic.ok, quadratic.detail);
const viaError = "quota".repeat(40000);
timed("the error path (status 429, message of 200 000 characters)", () =>
  classify429FromError({ status: 429, message: viaError })
);
// The account fallback reads every provider 429 text through the same words.
const { classifyErrorText } = await import("../../open-sse/services/accountFallback.ts");
timed("the account fallback on a 429 text of 200 000 characters", () =>
  classifyErrorText(viaError)
);
check(
  "the error path still says quota_exhausted and rate_limit",
  classify429FromError({ status: 429, message: "daily quota exceeded" }) === "quota_exhausted" &&
    classify429FromError({ status: 429, message: "too many requests" }) === "rate_limit" &&
    classify429FromError({ status: 503, message: "daily quota exceeded" }) === "transient"
);

console.log(failed ? `${failed} failed` : "all passed");
