// Cache writes of Claude models used with an Anthropic API key. Anthropic bills a 5-minute cache
// write at 1.25 times the input price, and the Claude subscription rows of the same table already
// do. The API key rows for Opus 4, 4.6, Sonnet 3.5, 4, 4.6, 5 and Haiku 4.5 billed it at the plain
// input price, so the dashboard cost and the spending limit of an API key counted a fifth less
// than Anthropic bills for every prompt written to the cache. In-process, no server.
//
//   DATA_DIR=$(mktemp -d) npx tsx --tsconfig tsconfig.json tests/checks/check-w2-claude-cache-write.mts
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

// Model ids as the Anthropic API key provider names them, with the list input price per million.
const MODELS: Array<[string, number]> = [
  ["claude-opus-4", 15],
  ["claude-opus-4-20250514", 15],
  ["claude-opus-4.6", 5],
  ["claude-opus-4-6", 5],
  ["claude-opus-4-6-20251031", 5],
  ["claude-sonnet-5", 2],
  ["claude-sonnet-4.6", 3],
  ["claude-sonnet-4-6", 3],
  ["claude-sonnet-4-6-20251031", 3],
  ["claude-sonnet-4", 3],
  ["claude-sonnet-4-20250514", 3],
  ["claude-sonnet-4-5-20250929", 3],
  ["claude-3-5-sonnet-20241022", 3],
  ["claude-haiku-4.5", 1],
  ["claude-haiku-4-5-20251001", 1],
];

for (const [model, input] of MODELS) {
  // A request of a million prompt tokens, all of them written to the cache.
  const cost = await calculateCost("anthropic", model, { input: 1_000_000, cacheCreation: 1_000_000 });
  check(
    `anthropic/${model}: a million cache-write tokens cost 1.25 times the input price`,
    near(cost, input * 1.25),
    `$${cost}, expected $${input * 1.25}`
  );
}

// The subscription rows were already right and stay so.
for (const model of ["claude-opus-4-6", "claude-sonnet-4-6", "claude-haiku-4-5-20251001"]) {
  const sub = (await getPricingForModel("claude", model)) as Record<string, number> | null;
  const key = (await getPricingForModel("anthropic", model)) as Record<string, number> | null;
  check(
    `${model}: same cache-write price for a subscription and an API key`,
    !!sub && !!key && sub.cache_creation === key.cache_creation,
    `subscription ${sub?.cache_creation}, API key ${key?.cache_creation}`
  );
}

// Input, output and cache-read prices do not move.
const opus46 = (await getPricingForModel("anthropic", "claude-opus-4.6")) as Record<string, number> | null;
check(
  "anthropic/claude-opus-4.6 keeps $5 / $25 / $0.5",
  opus46?.input === 5 && opus46?.output === 25 && opus46?.cached === 0.5,
  `${opus46?.input}/${opus46?.output}/${opus46?.cached}`
);

check("no request left the process", fetched.length === 0, fetched.join(", "));
process.exit(failed ? 1 : 0);
