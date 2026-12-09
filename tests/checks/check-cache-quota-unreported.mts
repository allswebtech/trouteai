// A usage window whose remaining fraction the upstream did not report (Antigravity's
// fractionReported: false, sent as 0 %) no longer marks an account exhausted: not for its own
// model, not account-wide, and not after a restart (no snapshot is written for it). A reported
// 0 % still blocks as before, and an unreported window does not hide a reported one.
// Run from the repository root:
//   DATA_DIR=$(mktemp -d) npx tsx --tsconfig tsconfig.json tests/checks/check-cache-quota-unreported.mts
process.on("warning", () => {});
for (const k of ["log", "info", "warn", "debug", "error"] as const) console[k] = () => {};

const qc = await import("../../src/domain/quotaCache.ts");

let failed = 0;
const check = (name: string, ok: boolean, detail = "") => {
  if (!ok) failed++;
  process.stdout.write(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}\n`);
};

const unreported = (resetAt: string | null = null) => ({
  used: 1000,
  total: 1000,
  resetAt,
  remainingPercentage: 0,
  unlimited: false,
  fractionReported: false,
});
const reported = (pct: number, resetAt: string | null = null) => ({
  used: 1000 - pct * 10,
  total: 1000,
  resetAt,
  remainingPercentage: pct,
  unlimited: false,
  fractionReported: true,
});
const later = new Date(Date.now() + 3_600_000).toISOString();

// Fresh account: every window unreported.
qc.setQuotaCache("agy-fresh", "antigravity", {
  "gemini-3-pro-high": unreported(),
  "claude-sonnet-4-5": unreported(),
});
check("fresh account is not exhausted account-wide", !qc.isAccountQuotaExhausted("agy-fresh"));
check(
  "fresh account is not exhausted for a model",
  !qc.isQuotaExhaustedForRequest("agy-fresh", "antigravity", "gemini-3-pro-high")
);
check(
  "nor for another model",
  !qc.isQuotaExhaustedForRequest("agy-fresh", "antigravity", "claude-sonnet-4-5")
);
check("no blocked-until time", qc.getQuotaBlockedUntil("agy-fresh", "gemini-3-pro-high") === null);

// Mixed: a reported 0 % still blocks its family, an unreported one next to it does not unblock it.
qc.setQuotaCache("agy-mixed", "antigravity", {
  "gemini-3-pro-high": reported(0, later),
  "gemini-3-pro-low": unreported(),
  "claude-sonnet-4-5": reported(60, later),
});
check(
  "a reported 0 % still blocks its model",
  qc.isQuotaExhaustedForRequest("agy-mixed", "antigravity", "gemini-3-pro-high")
);
check(
  "a model with quota left is usable",
  !qc.isQuotaExhaustedForRequest("agy-mixed", "antigravity", "claude-sonnet-4-5")
);

// Standard provider: an unreported window does not make "every window used up".
qc.setQuotaCache("std-1", "someprovider", { daily: unreported(), monthly: reported(40) });
check("standard: not exhausted with one unreported window", !qc.isAccountQuotaExhausted("std-1"));
qc.setQuotaCache("std-2", "someprovider", { daily: reported(0), monthly: unreported() });
check(
  "standard: a reported 0 % is still exhausted",
  qc.isQuotaExhaustedForRequest("std-2", "someprovider", null)
);

// Restart: the cache is rebuilt from snapshots, and no 0 % snapshot was written for the unknown.
qc.__clearForTests();
check(
  "after a restart the fresh account is still usable",
  !qc.isQuotaExhaustedForRequest("agy-fresh", "antigravity", "gemini-3-pro-high")
);
check(
  "after a restart a reported 0 % still blocks",
  qc.isQuotaExhaustedForRequest("agy-mixed", "antigravity", "gemini-3-pro-high")
);

// A window that was reported and is now unknown: the new reading carries no fact for it.
qc.setQuotaCache("agy-flip", "antigravity", { "gemini-3-flash": reported(50) });
qc.setQuotaCache("agy-flip", "antigravity", { "gemini-3-flash": unreported() });
check(
  "a reported window that turns unknown does not block",
  !qc.isQuotaExhaustedForRequest("agy-flip", "antigravity", "gemini-3-flash")
);
check(
  "a fractionReported true or missing window keeps its figure",
  (() => {
    qc.setQuotaCache("plain", "someprovider", { daily: { remainingPercentage: 0, resetAt: null } });
    return qc.isQuotaExhaustedForRequest("plain", "someprovider", null);
  })()
);

if (failed === 0) process.stdout.write("PASS  all unreported quota checks\n");
process.exit(failed ? 1 : 0);
