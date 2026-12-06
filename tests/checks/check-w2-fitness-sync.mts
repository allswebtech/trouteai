// Auto-combo task fitness reads the models.dev capabilities (layer 3 of its chain) as the
// models.dev sync saved them last, also when the sync ran after the first scored request.
// In-process, its own DATA_DIR, made-up model ids, no network.
//
//   DATA_DIR=$(mktemp -d) npx tsx --tsconfig tsconfig.json tests/checks/check-w2-fitness-sync.mts
import { getTaskFitnessWithSource } from "../../open-sse/services/autoCombo/taskFitness.ts";
import {
  clearModelsDevCapabilities,
  ensureCapabilitiesTable,
  saveModelsDevCapabilities,
} from "../../src/lib/modelsDevSync.ts";

let failed = 0;
const check = (name: string, ok: boolean, detail = "") => {
  if (!ok) failed++;
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`);
};

const cap = (over: Record<string, unknown>) => ({
  tool_call: null,
  reasoning: null,
  attachment: null,
  structured_output: null,
  temperature: null,
  modalities_input: "[]",
  modalities_output: "[]",
  knowledge_cutoff: null,
  release_date: null,
  last_updated: null,
  status: null,
  family: null,
  open_weights: null,
  limit_context: null,
  limit_input: null,
  limit_output: null,
  interleaved_field: null,
  ...over,
});

// Neither id matches a row of the static table or a wildcard boost.
const HOUSE = "zz-house-model";
const OTHER = "zz-other-model";
const fit = (model: string) => getTaskFitnessWithSource(model, "coding");
const shown = (r: { score: number; source: string }) => `${r.source} ${r.score}`;

// A server that answers before the first sync: the table is there and empty.
ensureCapabilitiesTable();
{
  const r = fit(HOUSE);
  check("before any sync: no models.dev tier", r.source === "wildcard_boost", shown(r));
}

// The first sync lands after that request and says the model reasons.
saveModelsDevCapabilities({
  "zz-prov": { [HOUSE]: cap({ reasoning: true, tool_call: true }) },
} as never);
{
  const r = fit(HOUSE);
  check(
    "after the first sync: the reasoning model gets the premium tier",
    r.source === "models_dev_tier" && r.score === 0.92,
    shown(r)
  );
}

// A later sync changes the model and adds another one.
saveModelsDevCapabilities({
  "zz-prov": {
    [HOUSE]: cap({ reasoning: false, tool_call: true, limit_context: 32000 }),
    [OTHER]: cap({ reasoning: false, tool_call: false }),
  },
} as never);
{
  const r = fit(HOUSE);
  check(
    "after a later sync: the changed model gets its new tier",
    r.source === "models_dev_tier" && r.score === 0.78,
    shown(r)
  );
  const o = fit(OTHER);
  check(
    "after a later sync: the added model gets a tier",
    o.source === "models_dev_tier" && o.score === 0.65,
    shown(o)
  );
}

// Clearing the synced data takes the tier away again.
clearModelsDevCapabilities();
{
  const r = fit(HOUSE);
  check(
    "after the synced data is cleared: no models.dev tier",
    r.source === "wildcard_boost",
    shown(r)
  );
}

if (failed > 0) process.exitCode = 1;
