// The request PII redaction finds e-mail addresses in time that grows with the text, not with
// its square: a client's crafted text of 40 KB (a run of "a-", or one "@" before a run of "a.")
// used to hold the event loop for about 5 s, 80 KB for about 30 s. Normal addresses are found
// and replaced as before.
//   DATA_DIR=$(mktemp -d) npx tsx --tsconfig tsconfig.json tests/checks/check-w2-pii-email-input.mts
import { processPII } from "../../src/shared/utils/inputSanitizer.ts";

const write = (line: string) => process.stdout.write(line + "\n");
let failed = 0;
const check = (name: string, ok: boolean, detail = "") => {
  if (!ok) failed++;
  write(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`);
};

const timed = (text: string) => {
  const t0 = performance.now();
  const result = processPII(text, true);
  return { ms: Math.round(performance.now() - t0), result };
};

// before the mend each took about 5000 ms; after it well under 100 ms
const LIMIT_MS = 1500;
const dashRun = timed("a-".repeat(20000));
check(
  `40 KB run of "a-" is scanned in under ${LIMIT_MS} ms`,
  dashRun.ms < LIMIT_MS,
  `${dashRun.ms} ms`
);
const dotRun = timed("x@" + "a.".repeat(20000));
check(
  `"@" before 40 KB of "a." is scanned in under ${LIMIT_MS} ms`,
  dotRun.ms < LIMIT_MS,
  `${dotRun.ms} ms`
);

// what the redaction gave before the mend (read on the earlier code)
const cases: Array<[string, string]> = [
  ["write to alpha@example.com today", "write to [EMAIL_REDACTED] today"],
  ["a.b-c+d_e%f@mail.example.co.uk, and x@y.io.", "[EMAIL_REDACTED], and [EMAIL_REDACTED]."],
  ["-abc@ex.com and .lead@ex.org", "-[EMAIL_REDACTED] and .[EMAIL_REDACTED]"],
  ["two: one@shop.example two@shop.example.net", "two: [EMAIL_REDACTED] [EMAIL_REDACTED]"],
  ["no address here @ all . com", "no address here @ all . com"],
  ["user@localhost user@ex.c", "user@localhost user@ex.c"],
  ["mixed CASE@Example.COM end", "mixed [EMAIL_REDACTED] end"],
  [
    "nested <alpha@example.com>; (beta@example.org)",
    "nested <[EMAIL_REDACTED]>; ([EMAIL_REDACTED])",
  ],
];
for (const [input, expected] of cases) {
  const got = processPII(input, true).text;
  check(`redacts ${JSON.stringify(input)} as before`, got === expected, got);
}
const counted = processPII("one@shop.example and two@shop.example", false);
check(
  "counts two addresses and leaves the text alone when not redacting",
  counted.text === "one@shop.example and two@shop.example" &&
    JSON.stringify(counted.detections) === '[{"type":"email","count":2}]',
  JSON.stringify(counted.detections)
);

if (failed) process.exitCode = 1;
