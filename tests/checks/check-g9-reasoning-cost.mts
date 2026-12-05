// The cost of a request whose usage holds reasoning tokens. In the OpenAI format (Codex, OpenAI,
// DeepSeek, Gemini through the OpenAI translator) completion_tokens already include
// completion_tokens_details.reasoning_tokens, so the reasoning part must not be priced twice.
// xAI and native Gemini report reasoning beside the output, and there the sum stays.
// The numbers are the probe's: 200 output tokens, 50 of them reasoning, $10 per million.
//   DATA_DIR=$(mktemp -d) npx tsx --tsconfig tsconfig.json tests/checks/check-g9-reasoning-cost.mts
const write = (line: string) => process.stdout.write(line + "\n");
let failed = 0;
const check = (name: string, ok: boolean, detail = "") => {
  if (!ok) failed++;
  write(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`);
};

const { computeCostFromPricing } = await import("../../src/lib/usage/costCalculator.ts");
const pricing = { input: 0, output: 10 };
const same = (a: number, b: number) => Math.abs(a - b) < 1e-12;

for (const provider of ["openai", "codex", "deepseek"]) {
  const cost = computeCostFromPricing(pricing, { output: 200, reasoning: 50 }, { provider });
  check(`${provider}: 200 output with 50 reasoning inside costs $0.002`, same(cost, 0.002), `$${cost}`);
}
const raw = computeCostFromPricing(
  pricing,
  { completion_tokens: 200, reasoning_tokens: 50 },
  { provider: "openai" }
);
check("the same with the raw usage field names", same(raw, 0.002), `$${raw}`);

const priced = computeCostFromPricing(
  { input: 0, output: 10, reasoning: 20 },
  { output: 200, reasoning: 50 },
  { provider: "openai" }
);
check("a reasoning price applies to the reasoning part only", same(priced, 150 * 10e-6 + 50 * 20e-6), `$${priced}`);

for (const provider of ["xai", "gemini"]) {
  const cost = computeCostFromPricing(pricing, { output: 200, reasoning: 50 }, { provider });
  check(`${provider}: reasoning beside the output is still added ($0.0025)`, same(cost, 0.0025), `$${cost}`);
}
const plain = computeCostFromPricing(pricing, { output: 200 }, { provider: "openai" });
check("no reasoning: unchanged", same(plain, 0.002), `$${plain}`);
const odd = computeCostFromPricing(pricing, { output: 10, reasoning: 50 }, { provider: "openai" });
check("more reasoning than output never gives a negative part", same(odd, 0.0005), `$${odd}`);
process.exit(failed ? 1 : 0);
