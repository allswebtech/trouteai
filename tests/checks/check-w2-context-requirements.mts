// A combo's contextRequirements (minContextWindow, preferLargeContext) read each target's
// context window by its model id, the same window the rest of combo routing reads. A target
// written "provider/model" is not taken for a model of unknown size.
// In-process, models of the built-in catalog.
//
//   DATA_DIR=$(mktemp -d) npx tsx --tsconfig tsconfig.json tests/checks/check-w2-context-requirements.mts
import { applyContextRequirements } from "../../open-sse/services/combo/contextRequirements.ts";
import { getModelContextLimitForModelString } from "../../open-sse/services/combo/comboStructure.ts";

let failed = 0;
const check = (name: string, ok: boolean, detail = "") => {
  if (!ok) failed++;
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`);
};

const quiet = { info() {}, warn() {}, debug() {}, error() {} };
const SMALL = "openai/gpt-4o";
const LARGE = "claude/claude-sonnet-4-5";
const UNKNOWN = "openai-compatible-shop/house-model";
const target = (modelStr: string, i: number) => ({
  kind: "model",
  stepId: `step-${i}`,
  executionKey: `step-${i}`,
  modelStr,
  provider: modelStr.split("/")[0],
  providerId: null,
  connectionId: null,
  weight: 0,
  label: null,
});
const names = (list: Array<{ modelStr: string }>) => list.map((t) => t.modelStr).join(", ");

const small = getModelContextLimitForModelString(SMALL);
const large = getModelContextLimitForModelString(LARGE);
check(
  "the catalog knows both windows, the second one larger",
  typeof small === "number" &&
    typeof large === "number" &&
    large > small &&
    getModelContextLimitForModelString(UNKNOWN) == null,
  `${SMALL} ${small}, ${LARGE} ${large}`
);

// 1. preferLargeContext puts the larger window first.
{
  const out = applyContextRequirements(
    [SMALL, LARGE].map(target) as never,
    { preferLargeContext: true },
    quiet
  );
  check(
    "preferLargeContext: the larger window comes first",
    out[0]?.modelStr === LARGE,
    names(out)
  );
}

// 2. strict minContextWindow between the two: only the large one, not the unknown one.
{
  const min = Math.round(((small as number) + (large as number)) / 2);
  const out = applyContextRequirements(
    [SMALL, LARGE, UNKNOWN].map(target) as never,
    { minContextWindow: min, contextFilterMode: "strict" },
    quiet
  );
  check(
    `strict minContextWindow ${min}: keeps the model that fits and drops the unknown one`,
    names(out) === LARGE,
    names(out)
  );
}

// 3. lenient minContextWindow: the model that fits and the unknown one stay, the small one goes.
{
  const min = Math.round(((small as number) + (large as number)) / 2);
  const out = applyContextRequirements(
    [SMALL, LARGE, UNKNOWN].map(target) as never,
    { minContextWindow: min, contextFilterMode: "lenient" },
    quiet
  );
  check(
    "lenient minContextWindow: the small one goes, the rest stay in order",
    names(out) === `${LARGE}, ${UNKNOWN}`,
    names(out)
  );
}

if (failed > 0) process.exitCode = 1;
