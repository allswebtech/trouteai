// A compression combo keeps every engine the combo route accepts. The route schema, the engine
// catalog and the global stacked pipeline all know "omniglyph"; a combo saved with it must read
// back with it, and the engine toggle must be able to add it to the default combo.
// In-process, made-up data only.
//
//   DATA_DIR=$(mktemp -d) npx tsx --tsconfig tsconfig.json tests/checks/check-w2-combo-engines.mts
import {
  createCompressionCombo,
  getCompressionCombo,
  getDefaultCompressionCombo,
  setEngineInDefaultCombo,
} from "../../src/lib/db/compressionCombos.ts";
import { normalizeStackedPipeline } from "../../src/lib/db/compression.ts";
import { stackedPipelineStepSchema } from "../../src/shared/validation/compressionConfigSchemas.ts";

let failed = 0;
const check = (name: string, ok: boolean, detail = "") => {
  if (!ok) failed++;
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`);
};

const step = { engine: "omniglyph" } as const;
check("the route schema accepts an omniglyph step", stackedPipelineStepSchema.safeParse(step).success);
check(
  "the global stacked pipeline keeps an omniglyph step",
  normalizeStackedPipeline([{ engine: "rtk" }, step]).some((s) => s.engine === "omniglyph")
);

const created = createCompressionCombo({
  name: "shop",
  pipeline: [{ engine: "rtk", intensity: "standard" }, step],
});
const readBack = getCompressionCombo(created.id);
const engines = (readBack?.pipeline ?? []).map((s) => s.engine).join(",");
check("a combo saved with omniglyph reads back with it", engines === "rtk,omniglyph", engines);

const before = (getDefaultCompressionCombo()?.pipeline ?? []).map((s) => s.engine).join(",");
const toggled = setEngineInDefaultCombo("omniglyph", true);
const after = (toggled?.pipeline ?? []).map((s) => s.engine).join(",");
check(
  "the engine toggle adds omniglyph to the default combo",
  toggled !== null && after === `${before},omniglyph`,
  `before ${before}, after ${toggled === null ? "null" : after}`
);

const off = setEngineInDefaultCombo("omniglyph", false);
const offEngines = (off?.pipeline ?? []).map((s) => s.engine).join(",");
check("the engine toggle takes omniglyph out again", offEngines === before, offEngines);

// Engines that worked before keep working the same way.
const plain = createCompressionCombo({
  name: "alpha",
  pipeline: [
    { engine: "rtk", intensity: "standard" },
    { engine: "caveman", intensity: "full" },
  ],
});
const plainEngines = (getCompressionCombo(plain.id)?.pipeline ?? []).map((s) => s.engine);
check("a combo of rtk and caveman reads back unchanged", plainEngines.join(",") === "rtk,caveman");
const unknown = createCompressionCombo({
  name: "example",
  pipeline: [{ engine: "rtk" }, { engine: "no-such-engine" } as never],
});
const unknownEngines = (getCompressionCombo(unknown.id)?.pipeline ?? []).map((s) => s.engine);
check("an unknown engine is still dropped on read", unknownEngines.join(",") === "rtk");
check("the toggle still refuses an unknown engine", setEngineInDefaultCombo("no-such-engine", true) === null);

process.exit(failed ? 1 : 0);
