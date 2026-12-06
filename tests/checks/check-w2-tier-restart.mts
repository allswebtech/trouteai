// A provider's routing tier set on the provider page (PUT /api/settings/tier-config) is saved in
// the tier_config table and handed to the resolver at once (open-sse/services/tierResolver.ts).
// After a restart the resolver starts again from the defaults, so the saved tier must be read
// back from the database; otherwise the page still shows the tier while routing ignores it.
// A fresh import of the resolver after the save stands in for the restart. A temporary data
// folder only; no network. Run from the repository root:
//   sh tests/checks/run.sh check-w2-tier-restart.mts
for (const level of ["log", "info", "debug", "warn"] as const) console[level] = () => {};
const { saveTierConfig, loadTierConfig } = await import("../../src/lib/db/tierConfig.ts");

let failed = 0;
function check(name: string, ok: boolean, detail = "") {
  if (!ok) failed++;
  process.stdout.write(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}\n`);
}

// What the route saves: the loaded config with one provider override added.
const before = loadTierConfig();
saveTierConfig({
  ...before,
  providerOverrides: [{ provider: "example-paid", tier: "free" }],
});

const resolver = await import("../../open-sse/services/tierResolver.ts");

const overridden = resolver.classifyTier("example-paid", "example-model");
check("the saved tier holds after a restart", overridden.tier === "free", overridden.reason);

const other = resolver.classifyTier("example-other", "example-model");
check(
  "a provider without an override keeps its cost tier",
  other.tier === "premium",
  `${other.tier}: ${other.reason}`
);

const freeByDefault = resolver.classifyTier("kiro", "claude-sonnet-5");
check("a provider free by default stays free", freeByDefault.tier === "free", freeByDefault.reason);

// A change made after the start still wins at once, as the route does it.
resolver.setTierConfig({
  ...before,
  providerOverrides: [{ provider: "example-paid", tier: "cheap" }],
});
const changed = resolver.classifyTier("example-paid", "example-model");
check("a later change wins at once", changed.tier === "cheap", changed.reason);

const cleared = { ...before, providerOverrides: [] };
resolver.setTierConfig(cleared);
const back = resolver.classifyTier("example-paid", "example-model");
check("a cleared override goes back to the cost tier", back.tier === "premium", back.reason);

process.exit(failed > 0 ? 1 : 0);
