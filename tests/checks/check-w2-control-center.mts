// The combo control center summary (src/lib/combos/controlCenter.ts). Its two sources use two
// scales: /api/combos/metrics gives percentages (0..100, comboMetrics.ts), /api/usage/combo-health
// gives the success rate as a fraction (0..1, comboHealth.ts). Run from the repository root:
//   DATA_DIR=$(mktemp -d) npx tsx --tsconfig tsconfig.json tests/checks/check-w2-control-center.mts
import { summarizeComboControlCenter } from "../../src/lib/combos/controlCenter.ts";

let n = 0;
let failed = 0;
function check(name: string, ok: boolean, detail = "") {
  n++;
  if (!ok) failed++;
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`);
}

const combo = { name: "shop", strategy: "round-robin", models: ["kiro/claude-sonnet-5-5", "kiro/claude-haiku-5-5"] };

// Metrics only (no health rows yet): percentages.
{
  const s = summarizeComboControlCenter(combo, {
    totalRequests: 200,
    successRate: 99,
    fallbackRate: 1,
    avgLatencyMs: 900,
  });
  check("1 % fallbacks stay 1 %", s.fallbackRate === 1, String(s.fallbackRate));
  check(
    "1 % fallbacks: no fallback warning",
    !s.healthReasons.includes("High fallback rate") && s.healthState === "healthy",
    `${s.healthState}: ${s.healthReasons.join("; ")}`
  );
}
{
  const s = summarizeComboControlCenter(combo, { totalRequests: 300, successRate: 1, fallbackRate: 0 });
  check("1 % success stays 1 %", s.successRate === 1, String(s.successRate));
  check("1 % success: critical", s.healthState === "critical", s.healthState);
}
{
  const s = summarizeComboControlCenter(combo, { totalRequests: 50, successRate: 90, fallbackRate: 25 });
  check("90 % success, 25 % fallbacks (unchanged)", s.successRate === 90 && s.fallbackRate === 25);
  check("25 % fallbacks: high fallback rate (unchanged)", s.healthReasons.includes("High fallback rate"));
}
{
  const s = summarizeComboControlCenter(combo, { totalRequests: 0, successRate: 0, fallbackRate: 0 });
  check("no traffic: idle (unchanged)", s.healthState === "idle" && s.successRate === 0, s.healthState);
}

// Health rows: a fraction (unchanged).
{
  const s = summarizeComboControlCenter(
    combo,
    { totalRequests: 10, successRate: 100, fallbackRate: 0 },
    { performance: { totalRequests: 40, successRate: 0.9725, avgLatencyMs: 700 } }
  );
  check("health 0.9725 reads 97 %", s.successRate === 97, String(s.successRate));
}
{
  const s = summarizeComboControlCenter(
    combo,
    { totalRequests: 10, successRate: 100, fallbackRate: 0 },
    { performance: { totalRequests: 40, successRate: 1 } }
  );
  check("health 1 reads 100 %", s.successRate === 100, String(s.successRate));
}

console.log(`${n - failed}/${n} passed`);
process.exit(failed > 0 ? 1 : 0);
