// Default prices for the Claude models the routing registry offers. A model without a price row
// costs $0 (costCalculator.ts), so the dashboard cost and the spending limit of an API key did
// not count Fable 5.2, Fable 5.1, Opus 5.5, Sonnet 5.5 and Haiku 5.5 at all, with a Claude
// subscription or with an Anthropic API key, nor the API key ids claude-opus-4.5 and
// claude-sonnet-4.5. The rates are Anthropic's list prices per million tokens. In-process.
//
//   DATA_DIR=$(mktemp -d) npx tsx --tsconfig tsconfig.json tests/checks/check-w2-claude-new-prices.mts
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

type List = { input: number; output: number; cached: number };
const NEW: Record<string, List> = {
  "claude-fable-5-2": { input: 8, output: 40, cached: 0.2 },
  "claude-fable-5-1": { input: 10, output: 50, cached: 0.25 },
  "claude-opus-5-5": { input: 4, output: 20, cached: 0.2 },
  "claude-sonnet-5-5": { input: 2, output: 10, cached: 0.1 },
  "claude-haiku-5-5": { input: 0.1, output: 0.5, cached: 0.01 },
};

for (const provider of ["claude", "anthropic"]) {
  for (const [model, list] of Object.entries(NEW)) {
    const row = (await getPricingForModel(provider, model)) as Record<string, number> | null;
    check(`${provider}/${model} has a price`, !!row);
    // A 100K prompt stays at the base rate: Haiku 5.5 has a long-context tier above it.
    const cost = await calculateCost(provider, model, { input: 100_000, output: 1_000_000 });
    const expected = list.input / 10 + list.output;
    check(
      `${provider}/${model}: a 100K prompt and a million output tokens cost $${expected}`,
      near(cost, expected),
      `$${cost}`
    );
    check(`${provider}/${model}: cache reads at $${list.cached}`, row?.cached === list.cached, String(row?.cached));
  }
}

// Above 100K prompt tokens Haiku 5.5 is billed at its long-context rates ($0.5 / $2.5).
for (const provider of ["claude", "anthropic"]) {
  const cost = await calculateCost(provider, "claude-haiku-5-5", {
    input: 1_000_000,
    output: 1_000_000,
  });
  check(`${provider}/claude-haiku-5-5: a million-token prompt uses the long-context rates`, near(cost, 3), `$${cost}`);
}

// The API key provider names these two with a dot; the dated ids were priced, the plain ones not.
for (const [model, input, output] of [
  ["claude-opus-4.5", 5, 25],
  ["claude-sonnet-4.5", 3, 15],
] as const) {
  const cost = await calculateCost("anthropic", model, { input: 1_000_000, output: 1_000_000 });
  check(`anthropic/${model}: a million input and output tokens cost $${input + output}`, near(cost, input + output), `$${cost}`);
}

// Rows that were already there keep their price.
const fable5 = await calculateCost("anthropic", "claude-fable-5", { input: 1_000_000 });
check("anthropic/claude-fable-5 input stays $10", near(fable5, 10), `$${fable5}`);
const opus5 = await calculateCost("claude", "claude-opus-5", { input: 1_000_000 });
check("claude/claude-opus-5 input stays $5", near(opus5, 5), `$${opus5}`);

check("no request left the process", fetched.length === 0, fetched.join(", "));
process.exit(failed ? 1 : 0);
