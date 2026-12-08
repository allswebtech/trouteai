// Token totals and reasoning tokens. Kiro (like OpenAI) counts its reasoning tokens inside the
// output tokens: an answer of 45000 output tokens that thought 40000 of them used 45000 output
// tokens, not 85000. xAI reports its reasoning beside the output, so there all three are added.
// Checked: the per-key token-limit counter written live (computeBillableTokens), the same counter
// rebuilt from usage_history (seedWindowUsageFromHistory), the key status total and the monthly
// self-tracked total. Cost keeps its own rule (check-g9-reasoning-cost.mts), from the same list.
//   sh tests/checks/run.sh check-reasoning-token-total.mts
import { computeBillableTokens } from "../../open-sse/handlers/chatCore/upstreamTimeouts.ts";
import {
  recordTokenUsage,
  seedWindowUsageFromHistory,
} from "../../open-sse/services/tokenLimitCounter.ts";
import { getWindowUsage, upsertTokenLimit } from "../../src/lib/db/tokenLimits.ts";
import { saveRequestUsage } from "../../src/lib/usage/usageHistory.ts";
import { getMonthlyProviderTokensForConnection } from "../../src/lib/usage/usageStats.ts";
import { buildApiKeySelfServiceStatus } from "../../src/lib/usage/apiKeySelfService.ts";

const write = (line: string) => process.stdout.write(line + "\n");
for (const k of ["log", "info", "warn", "debug"] as const) console[k] = () => {};

let failed = 0;
function check(name: string, ok: boolean, detail = "") {
  if (!ok) failed++;
  write(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`);
}
const settle = async () => {
  for (let i = 0; i < 5; i++) await new Promise((resolve) => setImmediate(resolve));
};

// A Kiro answer: 1000 input tokens, 45000 output tokens of which 40000 thinking. It used 46000.
const kiroUsage = {
  prompt_tokens: 1000,
  completion_tokens: 45000,
  total_tokens: 46000,
  completion_tokens_details: { reasoning_tokens: 40000 },
};
// An xAI answer: 1000 input tokens, 125 output tokens and 949 reasoning tokens beside them. 2074.
const xaiUsage = { prompt_tokens: 1000, completion_tokens: 125, reasoning_tokens: 949 };

const kiroBillable = computeBillableTokens(kiroUsage, "kiro");
check("a Kiro answer counts input + output (46000)", kiroBillable === 46000, String(kiroBillable));
const xaiBillable = computeBillableTokens(xaiUsage, "xai");
check("an xAI answer counts input + output + reasoning (2074)", xaiBillable === 2074, String(xaiBillable));
for (const provider of ["gemini", "antigravity", "agy", "xai-oauth"]) {
  const n = computeBillableTokens(xaiUsage, provider);
  check(`${provider} adds reasoning beside the output (2074)`, n === 2074, String(n));
}
for (const provider of ["openai", "codex", "cursor"]) {
  const n = computeBillableTokens(kiroUsage, provider);
  check(`${provider} counts reasoning inside the output (46000)`, n === 46000, String(n));
}

// The live counter and the one rebuilt from history: a key per kind and one with both.
const limitFor = (apiKeyId: string) =>
  upsertTokenLimit({
    apiKeyId,
    scopeType: "global",
    tokenLimit: 1_000_000_000,
    resetInterval: "daily",
  } as Parameters<typeof upsertTokenLimit>[0]);
const kiroLimit = limitFor("key-kiro");
const xaiLimit = limitFor("key-xai");
const bothLimit = limitFor("key-both");

async function answer(apiKeyId: string, provider: string, usage: object, n: number) {
  // As chatCore does: the counter from the usage, the row from the same usage.
  recordTokenUsage(apiKeyId, provider, `${provider}-model`, computeBillableTokens(usage, provider));
  await settle();
  await saveRequestUsage({
    provider,
    model: `${provider}-model`,
    connectionId: `conn-${provider}`,
    apiKeyId,
    apiKeyName: apiKeyId,
    requestId: `req-${apiKeyId}-${provider}-${n}`,
    tokens: usage,
    success: true,
  });
}
await answer("key-kiro", "kiro", kiroUsage, 1);
await answer("key-xai", "xai", xaiUsage, 1);
await answer("key-both", "kiro", kiroUsage, 1);
await answer("key-both", "xai", xaiUsage, 1);

for (const [name, limit, want] of [
  ["Kiro", kiroLimit, 46000],
  ["xAI", xaiLimit, 2074],
  ["Kiro and xAI", bothLimit, 48074],
] as const) {
  const live = getWindowUsage(limit);
  const rebuilt = seedWindowUsageFromHistory(limit);
  check(
    `${name}: the live counter and the one rebuilt from history both say ${want}`,
    live === want && rebuilt === want,
    `live ${live}, rebuilt ${rebuilt}`
  );
}

const status = await buildApiKeySelfServiceStatus(
  { id: "key-both", name: "key-both", scopes: ["self:usage"], allowedConnections: [] },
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
  "the key status total is 48074, with the reasoning breakdown kept (40949)",
  tokens.totalTokens === 48074 && tokens.reasoningTokens === 40949,
  JSON.stringify(tokens)
);

// Monthly self-tracked totals: two Kiro answers on conn-kiro, two xAI answers on conn-xai.
const kiroMonth = getMonthlyProviderTokensForConnection("kiro", "conn-kiro");
check("the Kiro monthly total counts input + output (92000)", kiroMonth === 92000, String(kiroMonth));
const xaiMonth = getMonthlyProviderTokensForConnection("xai", "conn-xai");
check("the xAI monthly total adds reasoning (4148)", xaiMonth === 4148, String(xaiMonth));

process.exit(failed > 0 ? 1 : 0);
