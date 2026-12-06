// The answer PII sanitizer finds e-mail addresses in linear time, with the same matches as the old
// global search of its pattern (that search took quadratic time on a long run such as "a.a.a…":
// about 5 s for 80k characters, with the event loop blocked).
// Run from the repository root:
//   DATA_DIR=$(mktemp -d) npx tsx --tsconfig tsconfig.json tests/checks/check-w2-pii-email.mts
process.env.PII_RESPONSE_SANITIZATION = "true";
process.env.PII_RESPONSE_SANITIZATION_MODE = "redact";
const write = (line: string) => process.stdout.write(line + "\n");
for (const k of ["log", "info", "warn", "debug", "error"] as const) console[k] = () => {};
const { sanitizePII } = await import("../../src/lib/piiSanitizer.ts");

let failed = 0;
const check = (name: string, ok: boolean, detail = "") => {
  if (!ok) failed++;
  write(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`);
};

// The old pattern, written out: its global search is what the sanitizer redacted before.
const OLD_EMAIL =
  /(?<=^|[^A-Za-z0-9])[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}(?=$|[^A-Za-z0-9])/g;
const expected = (text: string) => text.replace(OLD_EMAIL, "[EMAIL_REDACTED]");

let seed = 7;
const rand = (n: number) => {
  seed = (seed * 1103515245 + 12345) % 2147483648;
  return seed % n;
};
// No digits, colons or capitals, so no other pattern can match and the e-mail one decides alone.
const parts = ["a", "b", "x", "co", ".", ".", "@", "@", "-", "_", "%", "+", " ", "!", "é"];
const fixed = [
  "someone@example.com",
  "write to someone@example.com or other@example.org.",
  "x@a.bc.d@e.fg",
  "a.b.c@x.co",
  "a@b@c.de",
  "@a.bc",
  "a@.bc",
  "a.@b.cd.ef-gh",
  "mail:a+b%c@d-e.fg!",
  "é@a.bc",
  "aé@a.bc",
];
const samples = [
  ...fixed,
  ...Array.from({ length: 20000 }, () =>
    Array.from({ length: 1 + rand(24) }, () => parts[rand(parts.length)]).join("")
  ),
];
const diff = samples.find((text) => sanitizePII(text).text !== expected(text));
check(
  `same redaction as the old global search on ${samples.length} texts`,
  diff === undefined,
  diff === undefined ? "" : JSON.stringify([diff, sanitizePII(diff).text, expected(diff)])
);

const streamed = "see a.b@c.de";
check(
  "a streamed address at the end of the buffer still waits for more text",
  sanitizePII(streamed, true).endMatchIndex === 4 && sanitizePII(streamed, true).text === streamed
);

const long: Array<[string, string]> = [
  ["80k of a. without an @", "a.".repeat(40000)],
  ["80k of a. then an @ with no domain", "a.".repeat(40000) + "@"],
  ["an @ then 80k of a-", "x@" + "a-".repeat(40000)],
  ["80k of a. then a real address", "a.".repeat(40000) + " q@r.st"],
];
for (const [name, text] of long) {
  const start = performance.now();
  const out = sanitizePII(text).text;
  const ms = performance.now() - start;
  check(`${name}: under 500 ms`, ms < 500, `${ms.toFixed(1)} ms`);
  check(`${name}: same redaction as before`, out === expected(text));
}

// Digits and dots also feed the address, card and number patterns: the whole pass stays fast.
const digits = "1.".repeat(40000);
const digitsStart = performance.now();
sanitizePII(digits);
const digitsMs = performance.now() - digitsStart;
check("80k of 1. through every pattern: under 500 ms", digitsMs < 500, `${digitsMs.toFixed(1)} ms`);

write(failed ? `${failed} failed` : "all passed");
