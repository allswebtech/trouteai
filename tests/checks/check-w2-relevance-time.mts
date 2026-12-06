// Relevance compression on client text: the "never drop" sentence test (relevance engine) runs
// in linear time and gives the same answer as the old expression. Its key=value part `\w+=\S`
// rescanned a long word from every letter when no "=" followed (quadratic); `\w=\S` asks the
// same question, since `\w+` before "=" needs exactly one word character right before it.
// Run from the repository root:
//   DATA_DIR=$(mktemp -d) npx tsx --tsconfig tsconfig.json tests/checks/check-w2-relevance-time.mts
import fs from "node:fs";

const { relevanceEngine } =
  await import("../../open-sse/services/compression/engines/relevance/index.ts");

let failed = 0;
const check = (name: string, ok: boolean, detail = "") => {
  if (!ok) failed++;
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`);
};
const timeMs = (fn: () => unknown) => {
  const start = performance.now();
  fn();
  return performance.now() - start;
};
const BOUND_MS = 250;
let seed = 17;
const rand = (n: number) => {
  seed = (seed * 1103515245 + 12345) % 2147483648;
  return seed % n;
};
const fuzz = (parts: string[], count: number, maxParts = 12) =>
  Array.from({ length: count }, () =>
    Array.from({ length: 1 + rand(maxParts) }, () => parts[rand(parts.length)]).join("")
  );

// The expression as it was before the linear-time change, copied byte for byte.
const OLD_RE =
  /\d|https?:\/\/|(?:Error|Exception|TypeError|RangeError|SyntaxError|ReferenceError|Traceback):|```|^\s*at\s|\/[\w.-]+\/|\w+=\S/i;
const OLD_PART = /\w+=\S/i;
const OLD_WITHOUT_PART = new RegExp(OLD_RE.source.replace(`|${OLD_PART.source}`, ""), "i");

// The expression the module holds now, read from its source (it is not exported).
const moduleSource = fs.readFileSync(
  new URL("../../open-sse/services/compression/engines/relevance/index.ts", import.meta.url),
  "utf8"
);
const literal = moduleSource.match(/const SENTENCE_PRESERVE_RE =\s*\/(.+)\/i;\n/);
check("relevance holds SENTENCE_PRESERVE_RE as one literal", literal !== null);
const CURRENT_RE = literal ? new RegExp(literal[1], "i") : OLD_RE;

{
  const inputs = [
    "mode=fast",
    "a=b",
    "_=x",
    "a= b",
    "a =b",
    "=b",
    "é=b",
    "key==x",
    "x=\n",
    ...fuzz(["a", "Z", "_", "=", "=", " ", "\t", "\n", "é", "-", ".", "x", "y"], 8000),
  ];
  const diff = inputs.find((s) => CURRENT_RE.test(s) !== OLD_RE.test(s));
  const decided = inputs.filter((s) => OLD_RE.test(s) && !OLD_WITHOUT_PART.test(s)).length;
  check(
    `same answer as the old expression on ${inputs.length} sentences`,
    diff === undefined && decided > 0,
    diff === undefined ? `${decided} decided by the key=value part` : JSON.stringify(diff)
  );
}

// Through the engine, as a request whose last user message holds one very long word.
{
  const content = "a".repeat(40000) + ". Keep this short sentence. Another short one here.";
  const ms = timeMs(() =>
    relevanceEngine.apply({ messages: [{ role: "user", content }] }, { stepConfig: {} })
  );
  check(
    `relevance on a 40k-character word under ${BOUND_MS} ms`,
    ms < BOUND_MS,
    `${ms.toFixed(1)} ms`
  );
}

// What a working client gets stays the same: a key=value sentence is never dropped.
{
  const content =
    "Apples are red and sweet. The run uses mode=fast for the job. " +
    "Bananas are long and yellow and curved and soft. Pears grow on trees in the garden. " +
    "Tell me about apples.";
  const out = relevanceEngine.apply(
    { messages: [{ role: "user", content }] },
    { stepConfig: { budgetPercent: 0.1 } }
  );
  const text = String((out.body as { messages: Array<{ content: string }> }).messages[0].content);
  check(
    "a key=value sentence is kept while others are dropped",
    out.compressed && text.includes("mode=fast") && text.length < content.length,
    JSON.stringify(text)
  );
}

process.exitCode = failed ? 1 : 0;
