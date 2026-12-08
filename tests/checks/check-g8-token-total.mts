// Token totals built from usage_history (src/lib/usage). A stored row keeps the input tokens with
// the cached part inside them on every path (prompt_tokens counts cached tokens; the Claude path
// adds cache reads and writes to the input), so the cache columns are a breakdown and must not be
// added again. Reasoning tokens differ by provider: an OpenAI-format answer counts them inside
// completion_tokens, while xAI reports them beside it (12 prompt, 125 completion, 949 reasoning,
// 1086 total). The totals add the reasoning column only for a provider of REASONING_BESIDE_OUTPUT
// (costCalculator.ts), by the row's provider: xAI is counted in full, and an OpenAI-format or
// Kiro answer is not counted high by its reasoning part (check-reasoning-token-total.mts).
// Checked: the self-tracked Xiaomi MiMo monthly quota (its "used" number is compared with the plan
// limit), the self-tracked xAI usage and the token total of GET /v1/me/status.
// Run from the repository root:
//   sh tests/checks/run.sh check-g8-token-total.mts
import { saveRequestUsage } from "../../src/lib/usage/usageHistory.ts";
import { getMonthlyProviderTokensForConnection } from "../../src/lib/usage/usageStats.ts";
import { buildApiKeySelfServiceStatus } from "../../src/lib/usage/apiKeySelfService.ts";
import { getDbInstance } from "../../src/lib/db/core.ts";
import { getXiaomiMimoUsage } from "../../open-sse/services/usage/xiaomi-mimo.ts";
import { getXaiUsage } from "../../open-sse/services/usage/xai.ts";

const write = (line: string) => process.stdout.write(line + "\n");
for (const k of ["log", "info", "warn", "debug", "error"] as const) console[k] = () => {};

let failed = 0;
function check(name: string, ok: boolean, detail = "") {
  if (!ok) failed++;
  write(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`);
}

// A MiMo answer: 1000 prompt tokens of which 800 cached, 200 completion tokens. It used 1200.
await saveRequestUsage({
  provider: "xiaomi-mimo",
  model: "mimo-v2-flash",
  connectionId: "conn-mimo",
  apiKeyId: "key-1",
  apiKeyName: "key one",
  requestId: "req-mimo",
  tokens: { prompt_tokens: 1000, completion_tokens: 200, cached_tokens: 800 },
  success: true,
});

// An xAI answer: 1000 prompt tokens of which 800 cached, 125 completion tokens and 949 reasoning
// tokens beside them. It used 2074.
await saveRequestUsage({
  provider: "xai",
  model: "grok-4.3",
  connectionId: "conn-xai",
  apiKeyId: "key-1",
  apiKeyName: "key one",
  requestId: "req-xai",
  tokens: {
    prompt_tokens: 1000,
    completion_tokens: 125,
    cached_tokens: 800,
    reasoning_tokens: 949,
  },
  success: true,
});

const rows = getDbInstance()
  .prepare(
    "SELECT provider, tokens_input, tokens_output, tokens_cache_read, tokens_reasoning FROM usage_history ORDER BY provider"
  )
  .all() as Array<Record<string, number | string>>;
const mimoRow = rows.find((r) => r.provider === "xiaomi-mimo");
const xaiRow = rows.find((r) => r.provider === "xai");
check(
  "the rows keep what the answers said",
  mimoRow?.tokens_input === 1000 &&
    mimoRow?.tokens_output === 200 &&
    mimoRow?.tokens_cache_read === 800 &&
    xaiRow?.tokens_input === 1000 &&
    xaiRow?.tokens_output === 125 &&
    xaiRow?.tokens_cache_read === 800 &&
    xaiRow?.tokens_reasoning === 949,
  JSON.stringify(rows)
);

const mimoMonthly = getMonthlyProviderTokensForConnection("xiaomi-mimo", "conn-mimo");
check("the MiMo monthly count is 1200 tokens", mimoMonthly === 1200, String(mimoMonthly));

const mimo = (await getXiaomiMimoUsage("conn-mimo")) as {
  quotas?: { monthly?: { used?: number } };
};
check(
  "the Xiaomi MiMo quota shows 1200 used",
  mimo.quotas?.monthly?.used === 1200,
  JSON.stringify(mimo.quotas?.monthly)
);

const xaiMonthly = getMonthlyProviderTokensForConnection("xai", "conn-xai");
check("the xAI monthly count is 2074 tokens", xaiMonthly === 2074, String(xaiMonthly));

const xai = (await getXaiUsage("conn-xai")) as { quotas?: { monthly?: { used?: number } } };
check(
  "the xAI usage shows 2074 used",
  xai.quotas?.monthly?.used === 2074,
  JSON.stringify(xai.quotas?.monthly)
);

const status = await buildApiKeySelfServiceStatus(
  { id: "key-1", name: "key one", scopes: ["self:usage"], allowedConnections: [] },
  {
    getCostSummary: () => ({
      budget: null,
      totalCostMonth: 0,
      totalCostPeriod: 0,
      activeLimitUsd: 0,
      resetInterval: null,
      budgetResetAt: null,
      periodStartAt: null,
      nextResetAt: null,
      warningThreshold: null,
    }),
    checkBudget: () => null,
    getProviderConnectionById: async () => null,
    getProviderConnections: async () => [],
    fetchAndPersistProviderLimits: async () => ({ usage: {} }),
  }
);
const tokens = status.usage.tokens;
check(
  "the key status total is 3274 tokens, with the breakdown kept",
  tokens.totalTokens === 3274 &&
    tokens.inputTokens === 2000 &&
    tokens.outputTokens === 325 &&
    tokens.cacheReadTokens === 1600 &&
    tokens.reasoningTokens === 949,
  JSON.stringify(tokens)
);

process.exit(failed > 0 ? 1 : 0);
