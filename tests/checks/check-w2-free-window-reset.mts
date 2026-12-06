// OpenRouter's rate-limit headers correct the local ":free" window. A reset value from the
// provider that is no valid date must not break the window status (the usage view and the
// quota check read it); the status then shows the next UTC midnight as before.
import {
  clearFreeWindowState,
  correctFromRateLimitHeaders,
  getFreeWindowStatus,
} from "../../open-sse/services/openrouterFreeWindow.ts";

let failed = false;
function check(name: string, ok: boolean, detail = "") {
  if (ok) console.log(`PASS ${name}`);
  else {
    failed = true;
    console.log(`FAIL ${name}${detail ? `: ${detail}` : ""}`);
  }
}

function statusOf(key: string): { ok: boolean; reset: string; err: string } {
  try {
    const s = getFreeWindowStatus(key);
    return { ok: true, reset: s.dailyResetAt, err: "" };
  } catch (error) {
    return { ok: false, reset: "", err: (error as Error).message };
  }
}

const NOW = Date.UTC(2026, 11, 6, 3, 0, 0);
for (const [label, headers] of [
  ["x-ratelimit-reset 1e20", { "x-ratelimit-reset": "1e20" }],
  ["retry-after 1e15", { "retry-after": "1e15" }],
] as const) {
  clearFreeWindowState();
  correctFromRateLimitHeaders("acct:one", headers as Record<string, string>, NOW);
  const s = statusOf("acct:one");
  check(`${label}: window status still answers`, s.ok, s.err);
}

// Working values: unchanged.
clearFreeWindowState();
correctFromRateLimitHeaders("acct:two", { "x-ratelimit-reset": String(NOW + 3_600_000), "x-ratelimit-limit": "50", "x-ratelimit-remaining": "10" }, NOW);
const two = getFreeWindowStatus("acct:two", NOW);
check("reset in ms is used", two.dailyResetAt === new Date(NOW + 3_600_000).toISOString(), two.dailyResetAt);
check("server limit and remaining are used", two.dailyLimit === 50 && two.dailyUsed === 40 && two.dailyRemaining === 10);
clearFreeWindowState();
correctFromRateLimitHeaders("acct:three", { "x-ratelimit-reset": String(Math.floor(NOW / 1000) + 60) }, NOW);
check("reset in seconds is used", getFreeWindowStatus("acct:three", NOW).dailyResetAt === new Date(NOW + 60_000).toISOString());
clearFreeWindowState();
correctFromRateLimitHeaders("acct:four", { "retry-after": "120" }, NOW);
check("retry-after is used", getFreeWindowStatus("acct:four", NOW).dailyResetAt === new Date(NOW + 120_000).toISOString());
clearFreeWindowState();
check("no headers: next UTC midnight", getFreeWindowStatus("acct:five", NOW).dailyResetAt === "2026-12-07T00:00:00.000Z");

process.exit(failed ? 1 : 0);
