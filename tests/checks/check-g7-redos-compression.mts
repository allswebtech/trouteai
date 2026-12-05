// Prompt compression on client text: the GCF inline-array test and the RTK raw-output file
// name run in linear time with the same result as the old expressions
// (`/\[[^\]]*\]\s*:/` and `/^_+|_+$/g` took quadratic time on long crafted input).
// Run from the repository root:
//   DATA_DIR=$(mktemp -d) npx tsx --tsconfig tsconfig.json tests/checks/check-g7-redos-compression.mts
import path from "node:path";

const { needsQuote } =
  await import("../../open-sse/services/compression/engines/headroom/gcf/scalar.ts");
const { maybePersistRtkRawOutput } =
  await import("../../open-sse/services/compression/engines/rtk/rawOutput.ts");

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
let seed = 5;
const rand = (n: number) => {
  seed = (seed * 1103515245 + 12345) % 2147483648;
  return seed % n;
};
const fuzz = (parts: string[], count: number, maxParts = 10) =>
  Array.from({ length: count }, () =>
    Array.from({ length: 1 + rand(maxParts) }, () => parts[rand(parts.length)]).join("")
  );

// ── GCF: a value holding "[...]:" is quoted ──────────────────────────────────
{
  // Wrapped in letters, with none of the other quoting triggers (a plain space is the one
  // whitespace that is not a trigger by itself), needsQuote is exactly the inline-array test.
  const inputs = fuzz(["[", "]", ":", " ", "a", "b"], 4000).map((s) => `a${s}a`);
  const diff = inputs.find((s) => needsQuote(s) !== /\[[^\]]*\]\s*:/.test(s));
  check(
    `GCF needsQuote: same inline-array answer as the old expression on ${inputs.length} inputs`,
    diff === undefined,
    diff === undefined ? "" : JSON.stringify(diff)
  );
  const crafted = "a" + "[".repeat(40000) + "a";
  const ms = timeMs(() => needsQuote(crafted));
  check(`GCF needsQuote on 40k "[" under ${BOUND_MS} ms`, ms < BOUND_MS, `${ms.toFixed(1)} ms`);
}

// ── RTK raw output: the command slug in the file name ────────────────────────
{
  const oldSlug = (command: string) =>
    command
      .replace(/[^A-Za-z0-9_-]+/g, "_")
      .replace(/^_+|_+$/g, "")
      .slice(0, 48);
  const slugOf = (file: string) =>
    path
      .basename(file)
      .replace(/^\d+-/, "")
      .replace(/-[0-9a-f]{24}\.log$/, "");
  const commands = [
    "npm test",
    "__x__",
    "___",
    "!!!",
    "a_b-c",
    ...fuzz(["_", "a", "!", " ", "-", "/", "é"], 300),
  ];
  const diff = commands.find((command) => {
    const pointer = maybePersistRtkRawOutput("error: output line\n", {
      retention: "always",
      command,
    });
    return !pointer || slugOf(pointer.path) !== (oldSlug(command) || "tool-output");
  });
  check(
    `RTK file name slug: same as the old expressions on ${commands.length} commands`,
    diff === undefined,
    diff === undefined ? "" : JSON.stringify(diff)
  );
  const crafted = "a" + "_".repeat(40000) + "!a";
  const ms = timeMs(() =>
    maybePersistRtkRawOutput("error: output line\n", { retention: "always", command: crafted })
  );
  check(
    `RTK file name for a 40k crafted command under ${BOUND_MS} ms`,
    ms < BOUND_MS,
    `${ms.toFixed(1)} ms`
  );
}

console.log(failed ? `${failed} failed` : "all passed");
process.exit(failed ? 1 : 0);
