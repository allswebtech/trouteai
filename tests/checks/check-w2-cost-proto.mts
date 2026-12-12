// The tier of a model comes from its price. A model named like a built-in property of a plain
// object ("constructor", "__proto__") is an unknown model and gets the default price, never a
// function or Object.prototype read as its price.
import { getModelPricing } from "../../open-sse/services/providerCostData.ts";
import { getPricingForModel } from "../../src/shared/constants/pricing.ts";

let failed = false;
function check(name: string, ok: boolean, detail = "") {
  if (ok) console.log(`PASS ${name}`);
  else {
    failed = true;
    console.log(`FAIL ${name}${detail ? `: ${detail}` : ""}`);
  }
}

const DEFAULT = { inputCostPer1M: 5.0, outputCostPer1M: 15.0, isFree: false };
for (const name of ["constructor", "__proto__", "Constructor"]) {
  const p = getModelPricing("example", name) as unknown as Record<string, unknown>;
  check(
    `${name}: default price`,
    p.inputCostPer1M === DEFAULT.inputCostPer1M &&
      p.outputCostPer1M === DEFAULT.outputCostPer1M &&
      p.isFree === false,
    `${typeof p} input=${String(p.inputCostPer1M)}`
  );
}

// Known names keep their price: the shared pricing catalog answers before the built-in table.
const fable = getModelPricing("anthropic", "claude-fable-5");
const listed = getPricingForModel("anthropic", "claude-fable-5");
check(
  "claude-fable-5 keeps its catalog price",
  !!listed &&
    fable.inputCostPer1M === Number(listed.input) &&
    fable.outputCostPer1M === Number(listed.output) &&
    fable.isFree === false,
  `${fable.inputCostPer1M}/${fable.outputCostPer1M}`
);
const kimi = getModelPricing("kimi", "KIMI-K2-THINKING");
check("names are matched without case", kimi.isFree === true);
const unknown = getModelPricing("example", "some-new-model");
check("unknown model gets the default price", unknown.inputCostPer1M === 5 && unknown.outputCostPer1M === 15);

process.exit(failed ? 1 : 0);
