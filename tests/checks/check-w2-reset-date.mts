// Anthropic sends anthropic-ratelimit-requests-reset as an RFC 3339 time ("2026-12-06T02:00:30Z").
// When few requests are left, the request limiter (open-sse/services/rateLimitManager.ts,
// updateFromHeaders) refills its reservoir after that time. parseResetTime must read the date as
// the time left until it, not as the number in front of it (the year, read as 2026 seconds).
// Durations, seconds and Unix times keep their meaning. In-process; no network.
// Run from the repository root:
//   sh tests/checks/run.sh check-w2-reset-date.mts
const { parseResetTime } = await import("../../open-sse/services/rateLimitManager/headers.ts");

let failed = 0;
function check(name: string, ok: boolean, detail = "") {
  if (!ok) failed++;
  process.stdout.write(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}\n`);
}

const in30s = new Date(Date.now() + 30_000).toISOString();
const got = parseResetTime(in30s);
check(
  "an RFC 3339 reset time 30 s ahead is about 30 s",
  typeof got === "number" && got > 28_000 && got <= 30_000,
  `got ${got}`
);
const noFraction = new Date(Date.now() + 60_000).toISOString().replace(/\.\d+Z$/, "Z");
const got2 = parseResetTime(noFraction);
check(
  "an RFC 3339 time without fractions is about 60 s",
  typeof got2 === "number" && got2 > 58_000 && got2 <= 60_000,
  `got ${got2}`
);
const past = parseResetTime(new Date(Date.now() - 5_000).toISOString());
check("a reset time already past is 0", past === 0, `got ${past}`);

// What worked keeps its answer.
check('"60" is still 60 s', parseResetTime("60") === 60_000);
check('"1m30s" is still 90 s', parseResetTime("1m30s") === 90_000);
const unix = parseResetTime(String(Math.floor(Date.now() / 1000) + 20));
check("a Unix time 20 s ahead is still about 20 s", unix > 18_000 && unix <= 20_000, `got ${unix}`);
check('"soon" is still null', parseResetTime("soon") === null);

process.exit(failed > 0 ? 1 : 0);
