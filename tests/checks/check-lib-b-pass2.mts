// What the second pass of the lib-b port brings, proven on the code itself:
// - plugin hooks: inside a strict model-validation run (the execution guard) onRequest loads
//   no plugin and calls no handler, and a registered handler stops the run instead of being
//   skipped; outside it the hooks run as before; blocking hooks are never rate-limited;
// - the onStreamComplete hook: declared in a manifest (off by default), delivered with counts
//   only, a failing handler never fails the caller;
// - a local plugin install path must resolve inside the plugin sources folder: relative,
//   NUL, missing, outside, a file, a symlink out of the folder and a missing folder are refused;
// - a replayed Responses text tail carries the item id and content index a strict client
//   needs, and missing ids are filled only on output_text.delta;
// - the combo forecast resolves a combo that names another combo, and skips unnamed ones;
// - the scoring inspector normalizes stored weights as the router does (partial, strings).
// Offline, in the check's own data folder (run.sh). Run from the repository root:
//   sh tests/checks/run.sh check-lib-b-pass2.mts
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

process.env.TROUTEAI_DISABLE_BACKGROUND_SERVICES = "1";

const write = (line: string) => process.stdout.write(line + "\n");
for (const k of ["log", "info", "warn", "debug"] as const) console[k] = () => {};

let failed = 0;
function check(name: string, ok: boolean, detail = "") {
  if (!ok) failed++;
  write(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`);
}
async function rejects(fn: () => Promise<unknown>): Promise<string | null> {
  try {
    await fn();
    return null;
  } catch (err) {
    return err instanceof Error ? err.message : String(err);
  }
}

// ── plugin hooks and the execution guard ──
const hooks = await import("../../src/lib/plugins/hooks.ts");
const { withPluginExecutionGuard } = await import("../../src/lib/plugins/executionGuard.ts");
const ctx = () => ({
  requestId: "r1",
  model: "m",
  provider: "p",
  body: { messages: [] },
  metadata: {},
});
let requestCalls = 0;
let responseCalls = 0;
hooks.registerHook("onRequest", "made-up-plugin", () => {
  requestCalls++;
  return {};
});
hooks.registerHook("onResponse", "made-up-plugin", () => {
  responseCalls++;
  return undefined;
});

await hooks.runOnRequest(ctx() as any);
check("outside the guard onRequest runs the handler", requestCalls === 1, String(requestCalls));

const idleGuard = {
  assertIdle() {},
  reject(): never {
    throw new Error("plugin handler during a strict run");
  },
};
const idleResult = await withPluginExecutionGuard(idleGuard, () =>
  hooks.runOnRequest(ctx() as any)
);
check(
  "inside an idle guard onRequest loads no plugin and calls no handler",
  requestCalls === 1 && JSON.stringify(idleResult) === "{}",
  `${requestCalls} ${JSON.stringify(idleResult)}`
);

const busyGuard = {
  assertIdle() {
    throw new Error("a plugin policy is active");
  },
  reject(): never {
    throw new Error("plugin handler during a strict run");
  },
};
const busy = await rejects(() =>
  withPluginExecutionGuard(busyGuard, () => hooks.runOnRequest(ctx() as any))
);
check("a guard that is not idle stops onRequest", busy === "a plugin policy is active", busy ?? "");

const blocked = await rejects(() =>
  withPluginExecutionGuard(idleGuard, () => hooks.runOnResponse(ctx() as any, { ok: true }))
);
check(
  "a handler reached inside the guard stops the run instead of being skipped",
  blocked === "plugin handler during a strict run" && responseCalls === 0,
  `${blocked} ${responseCalls}`
);
await hooks.runOnResponse(ctx() as any, { ok: true });
check("outside the guard onResponse runs the handler", responseCalls === 1);
hooks.resetHooks();

// ── onStreamComplete ──
check("onStreamComplete is a built-in event", hooks.BUILTIN_EVENTS.includes("onStreamComplete"));
await hooks.runOnStreamComplete({ status: 200 });
check("onStreamComplete with no handler resolves", true);
const delivered: unknown[] = [];
hooks.registerHook("onStreamComplete", "made-up-plugin", (payload: unknown) => {
  delivered.push(payload);
});
hooks.registerHook("onStreamComplete", "broken-plugin", () => {
  throw new Error("handler broke");
});
const payload = {
  status: 200,
  requestId: "r1",
  usage: { prompt_tokens: 10, completion_tokens: 2 },
  timing: { latencyMs: 40, ttft: 5 },
  model: "m",
  provider: "p",
};
const failedDelivery = await rejects(() => hooks.runOnStreamComplete(payload));
check("a failing onStreamComplete handler does not fail the caller", failedDelivery === null);
check(
  "onStreamComplete delivers the counts and timing",
  delivered.length === 1 && JSON.stringify(delivered[0]) === JSON.stringify(payload),
  JSON.stringify(delivered)
);
hooks.resetHooks();

// ── blocking hooks are never rate-limited ──
// The per-plugin counter (100 calls a second) is shared by fire-and-forget events, so a
// policy plugin that also listens to onStreamComplete must still decide on every request.
let streamCalls = 0;
let policyCalls = 0;
hooks.registerHook("onStreamComplete", "policy-plugin", () => {
  streamCalls++;
});
hooks.registerHook("onRequest", "policy-plugin", () => {
  policyCalls++;
  return { blocked: true, response: { status: 403 } };
});
for (let i = 0; i < 101; i++) await hooks.emitHook("onStreamComplete", { status: 200 });
check("emitHook keeps its limit of 100 calls a second", streamCalls === 100, String(streamCalls));
let blockedCount = 0;
for (let i = 0; i < 101; i++) {
  const r = await hooks.emitHookBlocking("onRequest", ctx());
  if (r.blocked) blockedCount++;
}
check(
  "the 101st blocking call within one second still runs the handler and blocks",
  policyCalls === 101 && blockedCount === 101,
  `${policyCalls} ${blockedCount}`
);
hooks.resetHooks();

const { validateManifest } = await import("../../src/lib/plugins/manifest.ts");
const base = { name: "made-up-plugin", version: "1.0.0" };
check(
  "a manifest without onStreamComplete has it off",
  validateManifest(base).hooks.onStreamComplete === false
);
check(
  "a manifest can declare onStreamComplete",
  validateManifest({ ...base, hooks: { onStreamComplete: true } }).hooks.onStreamComplete === true
);

// ── local install path ──
const { resolvePluginInstallSource, getPluginSourcesDir } = await import(
  "../../src/lib/plugins/installSource.ts"
);
const box = mkdtempSync(join(tmpdir(), "lib-b-plugins-"));
const pluginRoot = join(box, "plugins");
const sources = getPluginSourcesDir(pluginRoot);
check("the sources folder sits next to the plugin folder", sources === join(box, "plugin-sources"));
const outside = join(box, "elsewhere");
mkdirSync(join(sources, "good", "lib"), { recursive: true });
mkdirSync(outside, { recursive: true });
writeFileSync(join(sources, "good", "plugin.json"), "{}");
writeFileSync(join(sources, "a-file"), "x");
mkdirSync(join(sources, "escapes"), { recursive: true });
symlinkSync(outside, join(sources, "escapes", "link"));
symlinkSync(outside, join(sources, "link-out"));
const refused = async (p: string, root = sources) =>
  (await rejects(() => resolvePluginInstallSource(p, root))) !== null;
check(
  "a folder inside the sources folder is accepted",
  (await resolvePluginInstallSource(join(sources, "good"), sources)) === join(sources, "good")
);
check("a relative path is refused", await refused("good"));
check("an empty path is refused", await refused(""));
check("a path with NUL is refused", await refused(join(sources, "good") + "\0x"));
check("a path outside the folder is refused", await refused(outside));
check("a path climbing out with .. is refused", await refused(join(sources, "..", "elsewhere")));
check("a missing path is refused", await refused(join(sources, "missing")));
check("a file is refused", await refused(join(sources, "a-file")));
check("a symlink to outside is refused", await refused(join(sources, "link-out")));
check("a folder holding a symlink to outside is refused", await refused(join(sources, "escapes")));
check(
  "a missing sources folder refuses everything",
  await refused(join(box, "none", "x"), join(box, "none"))
);
rmSync(box, { recursive: true, force: true });

// ── Responses text tails ──
const { responsesTextTailDelta, ensureResponsesTextDeltaIds } = await import(
  "../../src/lib/sseTextBuffers.ts"
);
const own = responsesTextTailDelta({ item_id: "it_1", content_index: 2 }, 3, "tail");
check(
  "a tail keeps the event's own item id and content index",
  own.type === "response.output_text.delta" &&
    own.item_id === "it_1" &&
    own.content_index === 2 &&
    own.output_index === 3 &&
    own.delta === "tail",
  JSON.stringify(own)
);
const fromItem = responsesTextTailDelta({ item: { id: "msg_x" } }, 1, "t");
check(
  "a tail after an item frame takes the item's id, content index 0",
  fromItem.item_id === "msg_x" && fromItem.content_index === 0,
  JSON.stringify(fromItem)
);
const positional = responsesTextTailDelta({ item: { id: 5 } }, 4, "t");
check("a tail without a usable id gets a positional one", positional.item_id === "msg_4");
const bare: Record<string, unknown> = { type: "response.output_text.delta", delta: "x" };
ensureResponsesTextDeltaIds(bare, 2);
check(
  "a delta without ids gets them",
  bare.item_id === "msg_2" && bare.content_index === 0,
  JSON.stringify(bare)
);
const kept: Record<string, unknown> = {
  type: "response.output_text.delta",
  item_id: "it_9",
  content_index: 1,
};
ensureResponsesTextDeltaIds(kept, 2);
check("ids a delta has are kept", kept.item_id === "it_9" && kept.content_index === 1);
const other: Record<string, unknown> = { type: "response.output_text.done" };
ensureResponsesTextDeltaIds(other, 2);
check("other events are left as they are", !("item_id" in other) && !("content_index" in other));

// ── combo forecast and scoring inspector ──
const { buildComboForecastResponse } = await import("../../src/lib/usage/comboForecast.ts");
const combos = [
  { id: "c-outer", name: "outer", strategy: "priority", models: ["inner", "openai/gpt-x"] },
  { id: "c-inner", name: "inner", strategy: "priority", models: ["anthropic/claude-y"] },
  { id: "c-unnamed", models: ["inner"] },
];
const forecast = await buildComboForecastResponse({
  range: "24h",
  horizon: "24h",
  comboId: "c-outer",
  combos,
});
const outer = forecast.combos[0] as any;
const targetModels = (outer?.targets ?? []).map((t: any) => t.modelStr ?? t.model).sort();
check(
  "the forecast resolves a combo that names another combo",
  JSON.stringify(targetModels) === JSON.stringify(["anthropic/claude-y", "openai/gpt-x"]),
  JSON.stringify(targetModels)
);
const all = await buildComboForecastResponse({ range: "24h", horizon: "24h", combos });
check(
  "an unnamed combo gets no forecast",
  all.combos.length === 2 && all.combos.every((c: any) => c.comboName !== ""),
  JSON.stringify(all.combos.map((c: any) => c.comboName))
);

const { buildComboScoringInspectorResponse } = await import(
  "../../src/lib/usage/comboScoringInspector.ts"
);
const { DEFAULT_WEIGHTS } = await import("../../open-sse/services/autoCombo/scoring.ts");
async function inspectWeights(weights: unknown) {
  const combo = {
    id: "c-auto",
    name: "auto",
    strategy: "auto",
    models: ["openai/gpt-x"],
    config: { weights },
  };
  const res = (await buildComboScoringInspectorResponse({
    range: "24h",
    horizon: "24h",
    comboId: "c-auto",
    combos: [combo],
    skipAutopilot: true,
  })) as any;
  const c = res.combos?.[0] ?? res.combo ?? res;
  return { weights: c.weights, source: c.weightSource ?? c.source };
}
const partial = await inspectWeights({ quota: 0.5, health: 0.5 });
const keys = Object.keys(DEFAULT_WEIGHTS).sort();
check(
  "partial stored weights come out complete, as the router uses them",
  partial.weights &&
    JSON.stringify(Object.keys(partial.weights).sort()) === JSON.stringify(keys) &&
    partial.weights.quota === 0.5 &&
    partial.weights.health === 0.5 &&
    partial.weights.costInv === 0,
  JSON.stringify(partial)
);
const strings = await inspectWeights({ quota: "3", health: "1" });
check(
  "weights stored as strings are read as numbers",
  strings.weights?.quota === 0.75 && strings.weights?.health === 0.25,
  JSON.stringify(strings)
);

process.exit(failed > 0 ? 1 : 0);
