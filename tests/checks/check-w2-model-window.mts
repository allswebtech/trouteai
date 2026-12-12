// A per-model usage window keeps its block after an account-wide window resets
// (src/domain/quotaCache.ts). Run from the repository root, with a throwaway data folder:
//   DATA_DIR=$(mktemp -d) npx tsx --tsconfig tsconfig.json tests/checks/check-w2-model-window.mts
import { randomUUID } from "node:crypto";
import {
  setQuotaCache,
  isQuotaExhaustedForRequest,
  getQuotaBlockedUntil,
} from "../../src/domain/quotaCache.ts";

const HOUR = 3600_000;
const realNow = Date.now;
let shiftMs = 0;
Date.now = () => realNow() + shiftMs;

const inHours = (h: number) => new Date(realNow() + h * HOUR).toISOString();
const q = (remainingPercentage: number, resetAt: string | null) => ({
  remainingPercentage,
  resetAt,
});

let n = 0;
let failed = 0;
function check(name: string, ok: boolean, detail = "") {
  n++;
  if (!ok) failed++;
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`);
}
function account(provider: string, quotas: Record<string, unknown>) {
  const id = `${provider}-${n}-${randomUUID().slice(0, 8)}`;
  setQuotaCache(id, provider, quotas);
  return id;
}

// Claude: the 5h window is used up and resets in 1 hour; the weekly Opus window is used up
// and resets in 30 hours. After the 5h reset, Sonnet is usable again, Opus is not.
{
  shiftMs = 0;
  const id = account("claude", {
    "session (5h)": q(0, inHours(1)),
    "weekly (7d)": q(50, inHours(90)),
    "weekly opus (7d)": q(0, inHours(30)),
  });
  check("before the 5h reset: opus blocked", isQuotaExhaustedForRequest(id, "claude", "claude-opus-5-5"));
  check(
    "before the 5h reset: sonnet blocked",
    isQuotaExhaustedForRequest(id, "claude", "claude-sonnet-5-5")
  );

  shiftMs = 2 * HOUR;
  const opusUntil = getQuotaBlockedUntil(id, "claude-opus-5-5");
  check(
    "after the 5h reset: opus blocked until the weekly opus reset",
    !!opusUntil && Math.abs(new Date(opusUntil).getTime() - (realNow() + 30 * HOUR)) < 5000,
    String(opusUntil)
  );
  check(
    "after the 5h reset: opus still blocked for routing",
    isQuotaExhaustedForRequest(id, "claude", "claude-opus-5-5")
  );
  check(
    "after the 5h reset: sonnet usable",
    !isQuotaExhaustedForRequest(id, "claude", "claude-sonnet-5-5")
  );
  check(
    "after the 5h reset: opus asked again, still blocked",
    isQuotaExhaustedForRequest(id, "claude", "claude-opus-5-5")
  );
}

// Claude: only the 5h window was used up. After its reset every model is usable (unchanged).
{
  shiftMs = 0;
  const id = account("claude", {
    "session (5h)": q(0, inHours(1)),
    "weekly (7d)": q(50, inHours(90)),
  });
  check("5h only, before reset: blocked", isQuotaExhaustedForRequest(id, "claude", "claude-opus-5-5"));
  shiftMs = 2 * HOUR;
  check(
    "5h only, after reset: opus usable",
    !isQuotaExhaustedForRequest(id, "claude", "claude-opus-5-5")
  );
}

// Codex: every window used up; the session resets in 1 hour, the Spark weekly window in 30 hours.
// After the session reset the Codex models are usable again, Spark is not.
{
  shiftMs = 0;
  const id = account("codex", {
    session: q(0, inHours(1)),
    gpt_5_3_codex_spark_weekly: q(0, inHours(30)),
  });
  check("codex before the session reset: spark blocked", isQuotaExhaustedForRequest(id, "codex", "gpt-5.3-codex-spark"));
  shiftMs = 2 * HOUR;
  check(
    "codex after the session reset: codex model usable",
    !isQuotaExhaustedForRequest(id, "codex", "gpt-5.5-codex")
  );
  check(
    "codex after the session reset: spark still blocked",
    isQuotaExhaustedForRequest(id, "codex", "gpt-5.3-codex-spark")
  );
  check("codex after the session reset: account-wide usable", !isQuotaExhaustedForRequest(id, "codex", null));
}

// Antigravity: the Gemini family resets in 1 hour, the Claude family in 30 hours.
{
  shiftMs = 0;
  const id = account("antigravity", {
    "gemini-3-pro": q(0, inHours(1)),
    "claude-sonnet-5-5": q(0, inHours(30)),
  });
  shiftMs = 2 * HOUR;
  check(
    "antigravity after the gemini reset: gemini usable",
    !isQuotaExhaustedForRequest(id, "antigravity", "gemini-3-pro")
  );
  check(
    "antigravity after the gemini reset: claude still blocked",
    isQuotaExhaustedForRequest(id, "antigravity", "claude-sonnet-5-5")
  );
}

// A credit-style account (every window empty) is usable after its earliest reset (unchanged).
{
  shiftMs = 0;
  const id = account("kiro", { credits: q(0, inHours(1)), bonus: q(0, inHours(40)) });
  check("credits empty, before reset: blocked", isQuotaExhaustedForRequest(id, "kiro", "claude-sonnet-5-5"));
  shiftMs = 2 * HOUR;
  check(
    "credits empty, after the earliest reset: usable",
    !isQuotaExhaustedForRequest(id, "kiro", "claude-sonnet-5-5")
  );
}

Date.now = realNow;
console.log(`${n - failed}/${n} passed`);
process.exit(failed > 0 ? 1 : 0);
