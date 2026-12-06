// Default prices for Claude models used with an Anthropic API key. Anthropic lists Opus 4.5, 4.6,
// 4.7 and 4.8 at $5 input / $25 output per million tokens and Fable 5 at $10 / $50, and the
// Claude subscription rows of the same table already use those. The API key rows for Opus 4.5,
// 4.7 and 4.8 pointed at the Opus 4 tier ($15 / $75) and Fable 5 had $15 / $75, so the dashboard
// cost and the spending limit of an API key counted three times (Fable 5: one and a half times)
// what Anthropic bills. In-process, no server.
//
//   DATA_DIR=$(mktemp -d) npx tsx --tsconfig tsconfig.json tests/checks/check-w2-claude-list-price.mts
import { calculateCost } from "../../src/lib/usage/costCalculator.ts";
import { getPricingForModel } from "../../src/lib/db/settings/pricing.ts";

// Set after the imports: an import can replace the global fetch. Nothing here may go out.
const fetched: string[] = [];
globalThis.fetch = (async (input: RequestInfo | URL) => {
  fetched.push(String(input instanceof Request ? input.url : input));
  throw new Error("no network in this check");
}) as typeof fetch;

let failed = 0;
const check = (name: string, ok: boolean, detail = "") => {
  if (!ok) failed++;
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`);
};
const near = (a: number, b: number) => Math.abs(a - b) < 1e-9;

// Model ids as the Anthropic API key provider names them, with the list price per million tokens.
const LIST: Array<{ model: string; input: number; output: number; cached: number }> = [
  { model: "claude-opus-4.8", input: 5, output: 25, cached: 0.5 },
  { model: "claude-opus-4-8", input: 5, output: 25, cached: 0.5 },
  { model: "claude-opus-4.7", input: 5, output: 25, cached: 0.5 },
  { model: "claude-opus-4-7", input: 5, output: 25, cached: 0.5 },
  { model: "claude-opus-4-5-20251101", input: 5, output: 25, cached: 0.5 },
  { model: "claude-fable-5", input: 10, output: 50, cached: 1 },
];

for (const { model, input, output, cached } of LIST) {
  const inCost = await calculateCost("anthropic", model, { input: 1_000_000 });
  const outCost = await calculateCost("anthropic", model, { output: 1_000_000 });
  check(`anthropic/${model}: a million input tokens cost $${input}`, near(inCost, input), `$${inCost}`);
  check(`anthropic/${model}: a million output tokens cost $${output}`, near(outCost, output), `$${outCost}`);
  const row = (await getPricingForModel("anthropic", model)) as Record<string, number> | null;
  check(`anthropic/${model}: cache reads at $${cached}`, row?.cached === cached, String(row?.cached));
  check(`anthropic/${model}: thinking at the output rate`, row?.reasoning === output, String(row?.reasoning));
}

// The same model costs the same per token with a subscription account and with an API key.
for (const model of ["claude-opus-4-8", "claude-opus-4-7", "claude-opus-4-5-20251101", "claude-fable-5", "claude-opus-4-6"]) {
  const sub = (await getPricingForModel("claude", model)) as Record<string, number> | null;
  const key = (await getPricingForModel("anthropic", model)) as Record<string, number> | null;
  check(
    `${model}: same input and output price for a subscription and an API key`,
    !!sub && !!key && sub.input === key.input && sub.output === key.output,
    `subscription ${sub?.input}/${sub?.output}, API key ${key?.input}/${key?.output}`
  );
}

// Opus 4 itself was listed at $15 / $75 and keeps that price.
const opus4 = (await getPricingForModel("anthropic", "claude-opus-4")) as Record<string, number> | null;
check("anthropic/claude-opus-4 keeps $15 / $75", opus4?.input === 15 && opus4?.output === 75, `${opus4?.input}/${opus4?.output}`);

check("no request left the process", fetched.length === 0, fetched.join(", "));
process.exit(failed ? 1 : 0);
