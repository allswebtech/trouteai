// An open balance window (unlimited, no total, no percentage: CrofAI's credits) carries no
// limit, so it never blocks an account (src/domain/quotaCache.ts). Run from the repository root:
//   DATA_DIR=$(mktemp -d) npx tsx --tsconfig tsconfig.json tests/checks/check-w2-open-balance.mts
import {
  setQuotaCache,
  isQuotaExhaustedForRequest,
  isAccountQuotaExhausted,
  getQuotaCache,
  __clearForTests,
} from "../../src/domain/quotaCache.ts";

let n = 0;
let failed = 0;
function check(name: string, ok: boolean, detail = "") {
  n++;
  if (!ok) failed++;
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`);
}

const inHours = (h: number) => new Date(Date.now() + h * 3600_000).toISOString();
// The shape open-sse/services/usage/crof.ts returns for the credits balance.
const credits = () => ({ used: 0, total: 0, remaining: 0, resetAt: null, unlimited: true });
const MODEL = "deepseek-v4-pro";

// Pay as you go: only the credits balance.
const payg = "crof-payg-alpha";
setQuotaCache(payg, "crof", { Credits: credits() });
check("pay as you go: usable for a model", !isQuotaExhaustedForRequest(payg, "crof", MODEL));
check("pay as you go: account usable", !isAccountQuotaExhausted(payg));

// A plan with daily requests used up, beside the credits balance: blocked until the reset.
const used = "crof-plan-used";
const reset = inHours(3);
setQuotaCache(used, "crof", {
  "Requests Today": { used: 1000, total: 1000, remaining: 0, resetAt: reset, unlimited: false },
  Credits: credits(),
});
check("plan used up: blocked (unchanged)", isQuotaExhaustedForRequest(used, "crof", MODEL));
check(
  "plan used up: until the daily reset (unchanged)",
  getQuotaCache(used)?.nextResetAt === reset,
  String(getQuotaCache(used)?.nextResetAt)
);

// A plan with requests left: usable (unchanged).
const left = "crof-plan-left";
setQuotaCache(left, "crof", {
  "Requests Today": { used: 10, total: 1000, remaining: 990, resetAt: inHours(3), unlimited: false },
  Credits: credits(),
});
check("plan with requests left: usable (unchanged)", !isQuotaExhaustedForRequest(left, "crof", MODEL));

// An unlimited window that states its percentage keeps it (Qoder, DeepSeek: 100).
const stated = "deepseek-stated";
setQuotaCache(stated, "deepseek", {
  credits_usd: { used: 0, total: 0, remaining: 5, remainingPercentage: 100, resetAt: null, unlimited: true },
});
check("unlimited with 100 %: usable (unchanged)", !isQuotaExhaustedForRequest(stated, "deepseek", MODEL));

// After a restart the stored rows decide.
__clearForTests();
check("pay as you go after a restart: usable", !isQuotaExhaustedForRequest(payg, "crof", MODEL));
check("plan used up after a restart: blocked (unchanged)", isQuotaExhaustedForRequest(used, "crof", MODEL));

console.log(`${n - failed}/${n} passed`);
process.exit(failed > 0 ? 1 : 0);
