// formatRetryAfter() writes "reset after 1m 30s" into the client's 429. It read the time with
// new Date(), which cannot parse an epoch time stored as a numeric string ("1781696905131.0",
// the form SQLite gives back for a number; see cooldownUntilMs in the same file), so the client
// read "reset after NaNs". It now reads the time as cooldownUntilMs does. ISO strings, Dates and
// numbers give the same text as before. Run from the repository root:
//   sh tests/checks/run.sh check-g8-retry-after-text.mts
const { formatRetryAfter } = await import("../../open-sse/services/accountFallback.ts");

let failed = 0;
const check = (name: string, ok: boolean, detail = "") => {
  if (!ok) failed++;
  process.stdout.write(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}\n`);
};

const inMs = 90_500;
const at = Date.now() + inMs;

const numericString = formatRetryAfter(`${at}.0`);
check("a numeric epoch string gives a time, not NaN", !numericString.includes("NaN"), numericString);
check("a numeric epoch string gives the right time", numericString === "reset after 1m 31s", numericString);
const integerString = formatRetryAfter(String(at));
check("an integer epoch string gives the right time", integerString === "reset after 1m 31s", integerString);

check("an unreadable time gives no text, not NaN", formatRetryAfter("soon") === "", formatRetryAfter("soon"));

// Unchanged for the forms the callers pass today.
check("an ISO string as before", formatRetryAfter(new Date(at).toISOString()) === "reset after 1m 31s");
check("a Date as before", formatRetryAfter(new Date(at)) === "reset after 1m 31s");
check("a number as before", formatRetryAfter(at) === "reset after 1m 31s");
check("a past time as before", formatRetryAfter(new Date(Date.now() - 1000).toISOString()) === "reset after 0s");
check("nothing as before", formatRetryAfter(null) === "" && formatRetryAfter("") === "");
const hours = formatRetryAfter(new Date(Date.now() + 2 * 3600_000 + 5_000).toISOString());
check("hours as before", hours === "reset after 2h 5s", hours);

process.stdout.write(failed ? `${failed} failed\n` : "all passed\n");
process.exit(failed ? 1 : 0);
