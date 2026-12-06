// A key's budget (src/domain/costRules.ts) when two route bundles each load their own copy of the
// module: the dashboard saves the budget through one copy, the request path checks it through
// another. The check loads the module twice (a different query on the import).
// Run from the repository root, with a throwaway data folder:
//   DATA_DIR=$(mktemp -d) npx tsx --tsconfig tsconfig.json tests/checks/check-w2-budget-copies.mts
let n = 0;
let failed = 0;
function check(name: string, ok: boolean, detail = "") {
  n++;
  if (!ok) failed++;
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`);
}

const dashboard = await import("../../src/domain/costRules.ts?copy=dashboard");
const requests = await import("../../src/domain/costRules.ts?copy=requests");
check("the module is loaded as two copies", dashboard.setBudget !== requests.setBudget);

const key = "key-shop";
dashboard.setBudget(key, { dailyLimitUsd: 1, resetInterval: "daily" });
requests.recordCost(key, 2);

const first = requests.checkBudget(key);
check("a 1 USD day limit with 2 USD spent: refused", first.allowed === false, JSON.stringify(first.activeLimitUsd));

dashboard.setBudget(key, { dailyLimitUsd: 100, resetInterval: "daily" });
const raised = requests.checkBudget(key);
check(
  "the owner raises the limit to 100 USD: the request path lets the key through",
  raised.allowed === true && raised.activeLimitUsd === 100,
  `allowed=${raised.allowed} limit=${raised.activeLimitUsd}`
);

dashboard.setBudget(key, { dailyLimitUsd: 1.5, resetInterval: "daily" });
const lowered = requests.checkBudget(key);
check(
  "the owner lowers the limit to 1.5 USD: refused again",
  lowered.allowed === false && lowered.activeLimitUsd === 1.5,
  `allowed=${lowered.allowed} limit=${lowered.activeLimitUsd}`
);

dashboard.deleteBudget(key);
const removed = requests.checkBudget(key);
check(
  "the owner removes the budget: no limit on the request path",
  removed.allowed === true && removed.activeLimitUsd === 0,
  `allowed=${removed.allowed} limit=${removed.activeLimitUsd}`
);

// One copy alone (unchanged).
{
  const other = "key-alpha";
  requests.setBudget(other, { dailyLimitUsd: 3, resetInterval: "daily" });
  requests.recordCost(other, 1);
  const one = requests.checkBudget(other);
  check("one copy: 1 of 3 USD spent, allowed", one.allowed === true && one.periodUsed === 1, String(one.periodUsed));
  requests.setBudget(other, { dailyLimitUsd: 0.5, resetInterval: "daily" });
  check("one copy: limit lowered to 0.5 USD, refused", requests.checkBudget(other).allowed === false);
}

requests.resetCostData();
console.log(`${n - failed}/${n} passed`);
process.exit(failed > 0 ? 1 : 0);
