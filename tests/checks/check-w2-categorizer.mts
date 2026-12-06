// Model categories and fitness (src/domain/assessment/categorizer.ts): the fitness of a model is
// scored with the tier the categorizer gives it. Run from the repository root:
//   DATA_DIR=$(mktemp -d) npx tsx --tsconfig tsconfig.json tests/checks/check-w2-categorizer.mts
import { Categorizer } from "../../src/domain/assessment/categorizer.ts";
import type { ModelAssessment } from "../../src/domain/assessment/types.ts";

let n = 0;
let failed = 0;
function check(name: string, ok: boolean, detail = "") {
  n++;
  if (!ok) failed++;
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`);
}

function assessment(modelId: string): ModelAssessment {
  const now = new Date(0).toISOString();
  return {
    id: `kiro/${modelId}`,
    modelId,
    providerId: "kiro",
    status: "working",
    latencyP50: 3000,
    latencyP95: 3000,
    successRate: 1,
    supportsVision: false,
    supportsToolCall: false,
    supportsStreaming: true,
    supportsStructuredOutput: false,
    maxContextWindow: null,
    maxOutputTokens: null,
    categories: [],
    fitnessScores: {} as ModelAssessment["fitnessScores"],
    // What the assessor stores before the categorizer runs.
    tier: "balanced",
    lastTested: now,
    lastError: null,
    consecutiveFails: 0,
    probeCount: 2,
    createdAt: now,
    updatedAt: now,
  };
}

const categorizer = new Categorizer();
const close = (a: number, b: number) => Math.abs(a - b) < 1e-9;

for (const [modelId, tier] of [
  ["claude-opus-5-5", "premium"],
  ["claude-haiku-5-5", "fast"],
  ["glm-5", "balanced"],
] as const) {
  const result = categorizer.assignCategoriesAndFitness(assessment(modelId));
  check(`${modelId}: tier ${tier}`, result.tier === tier, result.tier);
  const expected = categorizer.calculateFitness({ ...result }, "coding");
  check(
    `${modelId}: coding fitness scored with the ${tier} tier`,
    close(result.fitnessScores.coding ?? -1, expected),
    `${result.fitnessScores.coding} vs ${expected}`
  );
}

// Opus outranks a balanced model of the same speed and success.
{
  const opus = categorizer.assignCategoriesAndFitness(assessment("claude-opus-5-5"));
  const glm = categorizer.assignCategoriesAndFitness(assessment("glm-5"));
  check(
    "opus coding fitness above glm",
    (opus.fitnessScores.coding ?? 0) > (glm.fitnessScores.coding ?? 0),
    `${opus.fitnessScores.coding} vs ${glm.fitnessScores.coding}`
  );
}

console.log(`${n - failed}/${n} passed`);
process.exit(failed > 0 ? 1 : 0);
