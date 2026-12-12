// The cost of a request whose usage holds reasoning tokens. In the OpenAI format (Codex, OpenAI,
// DeepSeek, Gemini through the OpenAI translator) completion_tokens already include
// completion_tokens_details.reasoning_tokens, so the reasoning part must not be priced twice.
// xAI and native Gemini report reasoning beside the output, and there the sum stays. More reasoning
// than output cannot be inside it (a provider that reports separate buckets): both are priced.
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
for (const provider of ["openai", "openai-compatible-x", "xai"]) {
  const odd = computeCostFromPricing(pricing, { output: 10, reasoning: 50 }, { provider });
  check(
    `${provider}: more reasoning than output, separate buckets, both priced ($0.0006)`,
    same(odd, 0.0006),
    `$${odd}`
  );
}
const oddPriced = computeCostFromPricing(
  { input: 0, output: 10, reasoning: 20 },
  { output: 10, reasoning: 50 },
  { provider: "openai" }
);
check(
  "more reasoning than output: the output at its price, the reasoning at its own",
  same(oddPriced, 10 * 10e-6 + 50 * 20e-6),
  `$${oddPriced}`
);
const equal = computeCostFromPricing(pricing, { output: 50, reasoning: 50 }, { provider: "openai" });
check("reasoning equal to the output stays inside it ($0.0005)", same(equal, 0.0005), `$${equal}`);

const { computeBillableTokens } = await import("../../open-sse/handlers/chatCore/upstreamTimeouts.ts");
const billable = computeBillableTokens({ prompt_tokens: 0, completion_tokens: 10, reasoning_tokens: 50 }, "openai");
check("the token counter adds reasoning above the output (60)", billable === 60, String(billable));
const inside = computeBillableTokens(
  { prompt_tokens: 0, completion_tokens: 200, completion_tokens_details: { reasoning_tokens: 50 } },
  "openai"
);
check("the token counter keeps reasoning inside the output (200)", inside === 200, String(inside));
process.exit(failed ? 1 : 0);
