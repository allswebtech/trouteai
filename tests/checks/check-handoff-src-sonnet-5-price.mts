// Claude Sonnet 5 costs $2 / $10 per million tokens on Anthropic's price list (cache read $0.20,
// 5-minute cache write 1.25 times the input, thinking billed as output). The dashboard cost and
// the spending limit of a key use that price, with an Anthropic API key and with the Claude
// subscription alike. Sonnet 4.6 and Sonnet 5.5 keep theirs. In-process, no network.
// Run from the repository root:
//   sh tests/checks/run.sh check-handoff-src-sonnet-5-price.mts
import { calculateCost } from "../../src/lib/usage/costCalculator.ts";
import { getPricingForModel } from "../../src/lib/db/settings/pricing.ts";

globalThis.fetch = (async () => {
  throw new Error("no network in this check");
}) as typeof fetch;
const write = (line: string) => process.stdout.write(line + "\n");
let failed = 0;
const check = (name: string, ok: boolean, detail = "") => {
  if (!ok) failed++;
  write(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`);
};
const near = (a: number, b: number) => Math.abs(a - b) < 1e-9;
const M = 1_000_000;

for (const provider of ["anthropic", "cc", "claude"]) {
  const row = (await getPricingForModel(provider, "claude-sonnet-5")) as Record<
    string,
    number
  > | null;
  check(
    `${provider}/claude-sonnet-5 is priced $2 / $10, cache $0.2 read and $2.5 write`,
    row?.input === 2 &&
      row?.output === 10 &&
      row?.cached === 0.2 &&
      row?.cache_creation === 2.5 &&
      row?.reasoning === 10,
    JSON.stringify(row)
  );
  const input = await calculateCost(provider, "claude-sonnet-5", { input: M });
  check(`${provider}: a million input tokens cost $2`, near(input, 2), `$${input}`);
  const output = await calculateCost(provider, "claude-sonnet-5", { input: 0, output: M });
  check(`${provider}: a million output tokens cost $10`, near(output, 10), `$${output}`);
  const write5m = await calculateCost(provider, "claude-sonnet-5", {
    input: M,
    cacheCreation: M,
  });
  check(`${provider}: a million cache-write tokens cost $2.5`, near(write5m, 2.5), `$${write5m}`);
}

const keep: Array<[string, string, number, number]> = [
  ["anthropic", "claude-sonnet-4-6", 3, 15],
  ["anthropic", "claude-sonnet-5-5", 2, 10],
  ["cc", "claude-sonnet-4-6", 3, 15],
  ["cc", "claude-sonnet-5-5", 2, 10],
];
for (const [provider, model, input, output] of keep) {
  const row = (await getPricingForModel(provider, model)) as Record<string, number> | null;
  check(
    `${provider}/${model} keeps $${input} / $${output}`,
    row?.input === input && row?.output === output,
    JSON.stringify(row)
  );
}

write(failed ? `\n${failed} FAILED` : "\nall passed");
process.exit(failed ? 1 : 0);
