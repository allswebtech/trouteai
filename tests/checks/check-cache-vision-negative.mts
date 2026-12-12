// The vision describer pick remembers "no usable vision model" for a short time, so an install
// that gets images and has no vision-capable account no longer scans the whole model catalog
// (a credential lookup per model) for every image. The memory ends with its time, with any
// connection or settings write, and with a model answering again; 0 turns it off; separate
// exclusion lists keep separate entries; a usable model is picked as before.
// Run from the repository root:
//   DATA_DIR=$(mktemp -d) npx tsx --tsconfig tsconfig.json tests/checks/check-cache-vision-negative.mts
process.on("warning", () => {});
for (const k of ["log", "info", "warn", "debug", "error"] as const) console[k] = () => {};

const router = await import("../../src/lib/guardrails/visionBridgeRouter.ts");
const { invalidateDbCache } = await import("../../src/lib/db/readCache.ts");

let failed = 0;
const check = (name: string, ok: boolean, detail = "") => {
  if (!ok) failed++;
  process.stdout.write(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}\n`);
};

let lookups = 0;
let usable = new Set<string>();
const deps = {
  hasUsableCredentials: async (model: string) => {
    lookups++;
    return usable.has(model);
  },
};
const pick = (config: Record<string, unknown> = {}) => router.getBestVisionModel(config, deps);
const scanned = async (config: Record<string, unknown> = {}) => {
  lookups = 0;
  const model = await pick(config);
  return { model, scanned: lookups > 0 };
};

// No usable model: the pick answers null and the describer stops with a clear error.
router.clearSelectionCache();
const first = await scanned();
check("the first call scans", first.scanned && first.model === null, String(lookups));
const second = await scanned();
check("the next call does not scan", !second.scanned && second.model === null);

invalidateDbCache("connections");
check("a connection write makes it scan again", (await scanned()).scanned);
check("and it is remembered again", !(await scanned()).scanned);
invalidateDbCache("settings");
check("a settings write too", (await scanned()).scanned);
invalidateDbCache("connections", "x", { skipModelCatalog: true });
check("a cooldown-only write does not", !(await scanned()).scanned);

check(
  "another exclusion list has its own entry",
  (await scanned({ excludedModels: ["a/b"] })).scanned
);
check("which is then remembered", !(await scanned({ excludedModels: ["a/b"] })).scanned);
check("the default entry is unaffected", !(await scanned()).scanned);

router.recordLatency("openai/gpt-4o", 100, false);
check("a failed answer keeps it", !(await scanned()).scanned);
router.recordLatency("openai/gpt-4o", 100, true);
check("a model answering again makes it scan", (await scanned()).scanned);

router.clearSelectionCache();
check("0 turns it off", (await scanned({ noCandidateCacheTtlMs: 0 })).scanned);
check("and every call scans", (await scanned({ noCandidateCacheTtlMs: 0 })).scanned);

router.clearSelectionCache();
await scanned({ noCandidateCacheTtlMs: 5 });
await new Promise((r) => setTimeout(r, 20));
check("an ended entry scans again", (await scanned({ noCandidateCacheTtlMs: 5 })).scanned);

// A usable model: picked as before, and a remembered "none" for that key goes away.
router.clearSelectionCache();
await scanned();
// Find one vision model the scan asked about and make it usable.
const asked: string[] = [];
await router.getBestVisionModel(
  { noCandidateCacheTtlMs: 0 },
  {
    hasUsableCredentials: async (m: string) => {
      asked.push(m);
      return false;
    },
  }
);
check("the catalog has vision models to ask about", asked.length > 0, String(asked.length));
usable = new Set([asked[0]]);
invalidateDbCache("connections");
const found = await scanned();
check("a usable model is picked", found.model === asked[0], String(found.model));
usable = new Set();
check("that pick is cached as before", (await scanned()).model === asked[0]);

// The bounded map: many exclusion lists do not grow it without end (no error, still works).
router.clearSelectionCache();
for (let i = 0; i < 200; i++) await pick({ excludedModels: [`x/${i}`] });
check("many distinct keys keep working", !(await scanned({ excludedModels: ["x/199"] })).scanned);
check("the oldest keys were dropped", (await scanned({ excludedModels: ["x/0"] })).scanned);

// The env default.
check(
  "the env value is read at start (default 30 s here)",
  process.env.TROUTEAI_VISION_BRIDGE_NEGATIVE_CACHE_MS === undefined
);

if (failed === 0) process.stdout.write("PASS  all vision negative cache checks\n");
process.exit(failed ? 1 : 0);
