// Expressions that took quadratic time on a long crafted input, replaced by linear code that
// gives the same result. Each case: the same output as the old expression on edge cases and on
// random inputs, and a long crafted input that finishes under a bound (the old one took seconds).
// Run from the repository root:
//   DATA_DIR=$(mktemp -d) npx tsx --tsconfig tsconfig.json tests/checks/check-g7-redos.mts
import fs from "node:fs";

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

// A small seeded random source, so a failure can be repeated.
let seed = 7;
const rand = (n: number) => {
  seed = (seed * 1103515245 + 12345) % 2147483648;
  return seed % n;
};
const fuzz = (parts: string[], count: number, maxParts = 8) =>
  Array.from({ length: count }, () =>
    Array.from({ length: 1 + rand(maxParts) }, () => parts[rand(parts.length)]).join("")
  );

function equalOn(
  name: string,
  oldFn: (s: string) => string,
  newFn: (s: string) => string,
  inputs: string[]
) {
  const diff = inputs.find((s) => oldFn(s) !== newFn(s));
  check(
    `${name}: same result as the old expression on ${inputs.length} inputs`,
    diff === undefined,
    diff === undefined ? "" : `differs on ${JSON.stringify(diff)}`
  );
}

// ── Provider base URLs: the "/messages" endpoint suffix ──────────────────────
{
  let helper: ((value: string, allowVersion?: boolean) => string) | null = null;
  try {
    const mod = (await import("../../src/lib/providers/validation/urlHelpers.ts")) as Record<
      string,
      unknown
    >;
    if (typeof mod.stripMessagesEndpointSuffix === "function") {
      helper = mod.stripMessagesEndpointSuffix as (value: string, allowVersion?: boolean) => string;
    }
  } catch {
    helper = null;
  }
  check("urlHelpers exports a linear stripMessagesEndpointSuffix", helper !== null);
  if (helper) {
    const oldAnthropic = (s: string) => s.replace(/\/messages(?:\?[^#]*)?$/i, "");
    const oldCc = (s: string) => s.replace(/\/(?:v\d+\/)?messages(?:\?[^#]*)?$/i, "");
    const edges = [
      "",
      "https://api.example.test",
      "https://api.example.test/v1/messages",
      "https://api.example.test/v1/MESSAGES",
      "https://api.example.test/messages?beta=true",
      "https://api.example.test/messages?beta=true#x",
      "https://api.example.test/messages#x",
      "https://h/a#b/messages",
      "https://h/a?x=/messages?y",
      "https://h/a?x=/messages?y#z/messages",
      "https://h/v12/messages?x",
      "https://h/v/messages",
      "https://h/v1x/messages",
      "/messages",
      "/messages?",
      "messages",
      "/messages?a\nb",
    ];
    const random = fuzz(
      ["/", "messages", "MeSsAgEs", "?", "#", "v1/", "v", "12", "a", "\n", "/messages?", "/v2/"],
      4000
    );
    const inputs = [...edges, ...random];
    equalOn("Anthropic-compatible suffix", oldAnthropic, (s) => helper!(s), inputs);
    equalOn("Claude Code-compatible suffix", oldCc, (s) => helper!(s, true), inputs);

    const crafted = "/messages?".repeat(20000) + "#";
    const a = timeMs(() => helper!(crafted));
    const c = timeMs(() => helper!(crafted, true));
    const v = timeMs(() => helper!("/v" + "1".repeat(200000), true));
    check(
      `Anthropic-compatible suffix on 200k crafted chars under ${BOUND_MS} ms`,
      a < BOUND_MS,
      `${a.toFixed(1)} ms`
    );
    check(
      `Claude Code-compatible suffix on 200k crafted chars under ${BOUND_MS} ms`,
      c < BOUND_MS,
      `${c.toFixed(1)} ms`
    );
    check(
      `Claude Code-compatible suffix on a long version number under ${BOUND_MS} ms`,
      v < BOUND_MS,
      `${v.toFixed(1)} ms`
    );
  }

  for (const file of [
    "src/app/api/provider-nodes/route.ts",
    "src/app/api/provider-nodes/[id]/route.ts",
    "src/app/api/provider-nodes/validate/route.ts",
  ]) {
    const source = fs.readFileSync(file, "utf8");
    const slow = source.includes("messages(?:\\?[^#]*)?$");
    const uses = source.includes("stripMessagesEndpointSuffix(");
    check(
      `${file} strips the suffix with the linear helper`,
      !slow && uses,
      `slow pattern=${slow}, helper=${uses}`
    );
  }
}

console.log(failed ? `${failed} failed` : "all passed");
process.exit(failed ? 1 : 0);
