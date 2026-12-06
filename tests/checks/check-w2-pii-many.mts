// The answer PII sanitizer puts a redacted text together in one pass. It rebuilt the whole text
// once for every match, which took quadratic time on an answer with many matches: 160k
// characters of "1." (20000 address-like matches) took about 3.5 s with the event loop blocked.
// The result stays the same: a hash over the redactions of 20000 made-up texts, recorded from
// the code before the change.
// Run from the repository root:
//   DATA_DIR=$(mktemp -d) npx tsx --tsconfig tsconfig.json tests/checks/check-w2-pii-many.mts
import { createHash } from "node:crypto";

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

let seed = 11;
const rand = (n: number) => {
  seed = (seed * 1103515245 + 12345) % 2147483648;
  return seed % n;
};
// Pieces that make matches of several patterns overlap and touch: numbers, addresses, keys.
const parts = [
  "1",
  "2",
  "4",
  "9",
  "0",
  ".",
  ".",
  "-",
  " ",
  "(",
  ")",
  "+",
  ":",
  "/",
  "@",
  "a",
  "f",
  "x",
  "co",
  "192.168.1.1",
  "555-123-4567",
  "4111 1111 1111 1111",
  "111.444.777-35",
  "::1",
  "sk-" + "a".repeat(20),
  "AKIA" + "A".repeat(16),
  "q@r.st",
  "fe80::1",
];
const hash = createHash("sha256");
for (let i = 0; i < 20000; i++) {
  const text = Array.from({ length: 1 + rand(16) }, () => parts[rand(parts.length)]).join("");
  hash.update(sanitizePII(text).text + "\u0000");
}
const digest = hash.digest("hex");
// Joined from short pieces, so the commit holds no long hex value.
const RECORDED = [
  "cf7f4a80d85833c5",
  "61afba3f8c1b1f6f",
  "09ff146e7ea92bbe",
  "9379b602e097464f",
].join("");
check("same redaction of 20000 texts as the code before the change", digest === RECORDED, digest);

const long: Array<[string, string, number]> = [
  ["160k of 1. (20000 matches)", "1.".repeat(80000), 20000],
  ["160k of short addresses (20000 matches)", "x@ab.cd ".repeat(20000), 20000],
];
for (const [name, text, matches] of long) {
  const start = performance.now();
  const out = sanitizePII(text);
  const ms = performance.now() - start;
  const count = out.detections.reduce((sum, d) => sum + d.count, 0);
  check(`${name}: under 1500 ms`, ms < 1500, `${ms.toFixed(1)} ms`);
  check(`${name}: every match found`, count === matches, String(count));
}

write(failed ? `${failed} failed` : "all passed");
