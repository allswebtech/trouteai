// The provider cooldown (Settings > Resilience, opt-in) takes its default lengths from
// PROVIDER_COOLDOWN_MIN_MS and PROVIDER_COOLDOWN_MAX_MS. A value that is not a number (for
// example "5s") must fall back to the default length, the way RATE_LIMIT_MAX_WAIT_MS and
// RATE_LIMIT_MAX_QUEUE_DEPTH do. As NaN the cooldown never starts (elapsed < NaN is false) and
// its entries are never cleaned up (now - last > NaN is false).
// A temporary data folder only; no network. Run from the repository root:
//   sh tests/checks/run.sh check-w2-cooldown-env.mts
for (const level of ["log", "info", "debug", "warn"] as const) console[level] = () => {};
process.env.PROVIDER_COOLDOWN_MIN_MS = "5s";
process.env.PROVIDER_COOLDOWN_MAX_MS = "five minutes";
process.env.PROVIDER_COOLDOWN_ENABLED = "true";

const { DEFAULT_RESILIENCE_SETTINGS, resolveResilienceSettings } =
  await import("../../src/lib/resilience/settings.ts");
const tracker = await import("../../open-sse/services/providerCooldownTracker.ts");

let failed = 0;
function check(name: string, ok: boolean, detail = "") {
  if (!ok) failed++;
  process.stdout.write(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}\n`);
}

const defaults = DEFAULT_RESILIENCE_SETTINGS.providerCooldown;
check(
  "a minimum that is not a number falls back to 5 s",
  defaults.minRetryCooldownMs === 5000,
  String(defaults.minRetryCooldownMs)
);
check(
  "a maximum that is not a number falls back to 5 min",
  defaults.maxRetryCooldownMs === 300000,
  String(defaults.maxRetryCooldownMs)
);

const settings = resolveResilienceSettings({});
check("the cooldown stays switched on", settings.providerCooldown.enabled === true);

tracker.clearCooldownState();
tracker.recordProviderCooldown("example", "alpha", settings);
check(
  "a provider that failed is in cooldown",
  tracker.isProviderInCooldown("example", "alpha", settings) === true
);
const remaining = tracker.getRemainingCooldownMs("example", "alpha", settings);
check("its cooldown has time left", remaining > 0 && remaining <= 5000, String(remaining));

tracker.cleanupExpiredCooldownEntries(Date.now() + 2 * 24 * 60 * 60 * 1000);
check(
  "an old cooldown entry is cleaned up",
  tracker.getCooldownEntryCount() === 0,
  `entries ${tracker.getCooldownEntryCount()}`
);

tracker.clearCooldownState();
process.exit(failed > 0 ? 1 : 0);
