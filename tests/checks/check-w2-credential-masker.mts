// The credential masker (src/lib/guardrails/credentialMasker.ts) finds JWTs and private keys in
// linear time, with the same output as the old expressions. Those scanned the rest of the text
// again from every start ("eyJ" after a "-", or a BEGIN line with no END), so one request body of a
// few hundred kilobytes held the server for seconds while credential redaction was on.
// Each case: the same text and detections as the old expressions on edge cases and on random
// inputs, and a long crafted input that finishes under a bound.
//   DATA_DIR=$(mktemp -d) npx tsx --tsconfig tsconfig.json tests/checks/check-w2-credential-masker.mts
process.on("warning", () => {});
const { CREDENTIAL_PATTERNS, redactCredentials } =
  await import("../../src/lib/guardrails/credentialMasker.ts");

let failed = 0;
const check = (name: string, ok: boolean, detail = "") => {
  if (!ok) failed++;
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`);
};
let seed = 7;
const rand = (n: number) => {
  seed = (seed * 1103515245 + 12345) % 2147483648;
  return seed % n;
};
function pick<T>(list: T[]): T {
  return list[rand(list.length)];
}

// The old behaviour, written out: the old two expressions, the other patterns as they are.
const D = "-----";
const types = "(?:RSA |EC |DSA |OPENSSH |PGP )?";
const oldRegex: Record<string, RegExp> = {
  private_key: new RegExp(
    `${D}BEGIN ${types}PRIVATE KEY${D}[\\s\\S]*?${D}END ${types}PRIVATE KEY${D}`,
    "g"
  ),
  jwt: /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g,
};
check(
  "the two expressions are in the pattern list",
  Object.keys(oldRegex).every((name) => CREDENTIAL_PATTERNS.some((p) => p.name === name))
);
const oldPatterns = CREDENTIAL_PATTERNS.map((p) => ({
  name: p.name,
  replacement: p.replacement,
  regex: oldRegex[p.name] ?? p.regex,
}));
const oldRedact = (text: string) => {
  let result = text;
  const detections: Array<{ type: string; count: number }> = [];
  for (const p of oldPatterns) {
    p.regex.lastIndex = 0;
    const matches = result.match(p.regex);
    if (matches && matches.length > 0) {
      result = result.replace(p.regex, p.replacement);
      detections.push({ type: p.name, count: matches.length });
    }
  }
  return { text: result, detections, modified: result !== text };
};
const same = (text: string) =>
  JSON.stringify(redactCredentials(text)) === JSON.stringify(oldRedact(text));

// Pieces: token starts, token characters, dots, word ends, key lines of every type.
const J = "ey" + "J";
const seg = (n: number) =>
  Array.from({ length: n }, () => pick(["a", "Z", "9", "_", "-", "-", "q"])).join("");
const keyLine = (kind: "BEGIN" | "END") =>
  `${D}${kind} ${pick(["", "RSA ", "EC ", "OPENSSH ", "PGP ", "DSA "])}PRIVATE KEY${D}`;
const jwtLike = () =>
  J +
  seg(8 + rand(6)) +
  pick([".", ".", "", "-"]) +
  seg(8 + rand(6)) +
  pick([".", "."]) +
  seg(8 + rand(6)) +
  pick(["", "-", "--", " ", ".", "x", "\n"]);
const units = [
  () => J,
  () => seg(1 + rand(12)),
  () => pick([".", " ", "\n", "-", '"', ":", "=", "a", "abcdefghij", "é"]),
  jwtLike,
  jwtLike,
  () => keyLine("BEGIN"),
  () => keyLine("END"),
  () => pick([D, "END ", "PRIVATE KEY", "BEGIN ", "Bearer "]),
  () => pick([`BEGIN PRIVATE KEY${D}`, `END RSA PRIVATE KEY${D}`, `END PRIVATE KEY${D}x`]),
  () => `Authorization: Bearer ${jwtLike()}`,
];

const blockBody = "MII" + "Ev" + "QIBADANBgkqh\nkiG9w0BAQEFAASC\n";
const goodJwt = `${J}headerpart01.${J}payloadpart1.signaturepart`;
const edges = [
  "",
  "plain text",
  goodJwt,
  `x ${goodJwt} y`,
  `abc-${goodJwt}`,
  `${goodJwt}---`,
  `${goodJwt}.`,
  `${goodJwt}-x`,
  `${J}aaaaaaaaaa.bbbbbbbbbb.ccccccccc-`,
  `${J}aaaaaaaaaa.bbbbbbbbbb.----------cccc`,
  `${J}aaaaaaaaaa.bbbbbbbbbb.----------`,
  `${J}aaaaaaaaa.bbbbbbbbbb.cccccccccc`,
  `-${J}aaaaaaaaaa-${J}bbbbbbbbbb.cccccccccc.dddddddddd`,
  `${J}aaaaaaaaaa.${J}bbbbbbbbbb.cccccccccc.${J}dddddddddd.eeeeeeeeee.ffffffffff`,
  `${J}aaaaaaaaaa.bbbbbbbbbb`,
  `${J}.`,
  `${J}`,
  `${D}BEGIN PRIVATE KEY${D}\n${blockBody}${D}END PRIVATE KEY${D}`,
  `${D}BEGIN RSA PRIVATE KEY${D}\n${blockBody}${D}END EC PRIVATE KEY${D} after`,
  `${D}BEGIN PRIVATE KEY${D}END PRIVATE KEY${D}`,
  `${D}BEGIN PRIVATE KEY${D}${D}END PRIVATE KEY${D}`,
  `${D}BEGIN PRIVATE KEY${D} no end`,
  `${D}BEGIN PRIVATE KEY${D}\n${D}BEGIN PRIVATE KEY${D}\nx\n${D}END PRIVATE KEY${D}`,
  `${D}END PRIVATE KEY${D} ${D}BEGIN PRIVATE KEY${D} x`,
  `${D}BEGIN PRIVATE KEY${D}a${D}END PRIVATE KEY${D}b${D}BEGIN PRIVATE KEY${D}c`,
  `${D}BEGIN PRIVATE KEY${D}a${D}END PRIVATE KEY${D}BEGIN PRIVATE KEY${D}b${D}END PRIVATE KEY${D}`,
  `${D}BEGIN PRIVATE KEY${D}a${D}END PRIVATE KEY${D}BEGIN PRIVATE KEY${D}b${D}END PRIVATE KEY`,
  `${D}BEGIN PRIVATE KEY${D}a${D}END PRIVATE KEY${D}END PRIVATE KEY${D}`,
  `${J}aaaaaaaaaa.bbbbbbbbbb.cccccccccc-${J}dddddddddd.eeeeeeeeee.ffffffffff`,
  `${J}aaaaaaaaaa.bbbbbbbbbb.cccccccccc-${J}dddddddddd-`,
  `${J}aaa-${J}bbbbbbbbbb.cccccccccc.dddddddddd`,
  `Authorization: Bearer ${goodJwt}`,
];
const edgeDiff = edges.find((text) => !same(text));
check(
  `edge cases: same text and detections as the old expressions on ${edges.length} inputs`,
  edgeDiff === undefined,
  edgeDiff === undefined ? "" : JSON.stringify(edgeDiff)
);

const randoms = Array.from({ length: 4000 }, () =>
  Array.from({ length: 1 + rand(14) }, () => pick(units)()).join("")
);
const found = { jwt: 0, private_key: 0 };
for (const text of randoms) {
  for (const d of oldRedact(text).detections) {
    if (d.type === "jwt" || d.type === "private_key") found[d.type] += d.count;
  }
}
check(
  "the random inputs hold JWTs and private keys for the old expressions to find",
  found.jwt > 200 && found.private_key > 200,
  JSON.stringify(found)
);
const randDiff = randoms.find((text) => !same(text));
check(
  `random inputs: same text and detections as the old expressions on ${randoms.length} inputs`,
  randDiff === undefined,
  randDiff === undefined ? "" : JSON.stringify(randDiff)
);

const keyBlock = `${D}BEGIN PRIVATE KEY${D}\n${blockBody}${D}END PRIVATE KEY${D}`;
const known = redactCredentials(`a ${goodJwt} b ${keyBlock} c`);
check(
  "a JWT and a private key are still redacted",
  known.text === "a [REDACTED:jwt] b [REDACTED:private_key] c" &&
    JSON.stringify(known.detections) ===
      JSON.stringify([
        { type: "private_key", count: 1 },
        { type: "jwt", count: 1 },
      ]),
  known.text
);

const timed = (label: string, text: string, boundMs: number) => {
  const start = performance.now();
  redactCredentials(text);
  const ms = performance.now() - start;
  check(`${label} (${text.length} chars) under ${boundMs} ms`, ms < boundMs, `${ms.toFixed(1)} ms`);
};
timed("6000 token starts in one run", ("-" + J + "a".repeat(12)).repeat(6000), 300);
timed("8000 key lines with no end", `${D}BEGIN PRIVATE KEY${D}\n`.repeat(8000), 300);

console.log(failed ? `${failed} failed` : "all passed");
process.exit(failed ? 1 : 0);
