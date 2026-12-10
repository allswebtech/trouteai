// The REASONING_REPLAY_ENABLED feature flag (Settings, Feature flags; on by default):
// - on (the default, or set to true): reasoning is stored and replayed as before;
// - off (dashboard override or environment): nothing is stored, nothing is replayed, and an entry
//   stored before is not served while it is off; turned on again, replay works again;
// - the flag is listed with its dashboard text.
// Run from the repository root:
//   DATA_DIR=$(mktemp -d) npx tsx --tsconfig tsconfig.json tests/checks/check-cache-reasoning-replay-flag.mts
import fs from "node:fs";

process.on("warning", () => {});
for (const k of ["log", "info", "warn", "debug", "error"] as const) console[k] = () => {};
delete process.env.REASONING_REPLAY_ENABLED;

const rc = await import("../../open-sse/services/reasoningCache.ts");
const { getReasoningCache, setReasoningCache } = await import("../../src/lib/db/reasoningCache.ts");
const { setFeatureFlagOverride, removeFeatureFlagOverride } =
  await import("../../src/lib/db/featureFlags.ts");
const { FEATURE_FLAG_DEFINITIONS } =
  await import("../../src/shared/constants/featureFlagDefinitions.ts");

let failed = 0;
const check = (name: string, ok: boolean, detail = "") => {
  if (!ok) failed++;
  process.stdout.write(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}\n`);
};

const def = FEATURE_FLAG_DEFINITIONS.find((d) => d.key === "REASONING_REPLAY_ENABLED");
check(
  "the flag is defined, boolean, on by default",
  def?.type === "boolean" && def?.defaultValue === "true"
);
const en = JSON.parse(
  fs.readFileSync(new URL("../../src/i18n/messages/en.json", import.meta.url), "utf8")
) as Record<string, unknown>;
check("the dashboard has its text", JSON.stringify(en).includes('"REASONING_REPLAY_ENABLED"'));

// Default: on.
rc.clearReasoningCacheAll();
rc.cacheReasoning("call_on", "deepseek", "deepseek-chat", "Store me");
check("default on: stored", getReasoningCache("call_on")?.reasoning === "Store me");
check("default on: replayed", rc.lookupReasoning("call_on") === "Store me");

// Off through the dashboard override.
setFeatureFlagOverride("REASONING_REPLAY_ENABLED", "false");
rc.cacheReasoning("call_off", "deepseek", "deepseek-chat", "Do not store");
check("off: nothing stored", getReasoningCache("call_off") === null);
check("off: an entry stored before is not replayed", rc.lookupReasoning("call_on") === null);
setReasoningCache("call_db", "deepseek", "deepseek-chat", "In the database", 60_000);
check("off: a database entry is not replayed", rc.lookupReasoning("call_db") === null);
check(
  "off: the assistant-message path stores nothing",
  rc.cacheReasoningFromAssistantMessage(
    { role: "assistant", reasoning_content: "x", tool_calls: [{ id: "call_msg" }] } as never,
    "deepseek",
    "deepseek-chat"
  ) >= 0 && getReasoningCache("call_msg") === null
);

// On again.
setFeatureFlagOverride("REASONING_REPLAY_ENABLED", "true");
check("on again: the earlier entry is replayed", rc.lookupReasoning("call_on") === "Store me");
removeFeatureFlagOverride("REASONING_REPLAY_ENABLED");

// Off through the environment.
process.env.REASONING_REPLAY_ENABLED = "false";
check("off by environment: not replayed", rc.lookupReasoning("call_on") === null);
delete process.env.REASONING_REPLAY_ENABLED;
check("environment cleared: replayed again", rc.lookupReasoning("call_on") === "Store me");

// The flag read on the replay path stays cheap.
const t0 = performance.now();
for (let i = 0; i < 20_000; i++) rc.lookupReasoning("call_on");
const us = ((performance.now() - t0) / 20_000) * 1000;
check("a lookup with the flag read stays under 20 us", us < 20, `${us.toFixed(2)} us`);

rc.clearReasoningCacheAll();
process.stdout.write(failed ? `\n${failed} check(s) FAILED\n` : "\nAll checks passed\n");
process.exit(failed ? 1 : 0);
