// The Codex quota cache holds 200 entries and drops the oldest one to make room for a new one.
// It asked whether the bare connection id was cached, but entries are stored under the id and
// the model scope ("conn:codex", "conn:spark"), so the answer was always "no": refreshing an
// entry already in a full cache also dropped the oldest entry of another account, which then
// cost an extra usage call. In-process: the usage endpoint is a stubbed fetch.
//
//   DATA_DIR=$(mktemp -d) npx tsx --tsconfig tsconfig.json tests/checks/check-w2-codex-cache.mts
process.on("warning", () => {});
process.env.TROUTEAI_QUOTA_FETCH_MIN_INTERVAL_MS = "0";

const codex = await import("../../open-sse/services/codexQuotaFetcher.ts");

let failed = 0;
const check = (name: string, ok: boolean, detail = "") => {
  if (!ok) failed++;
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`);
};

let calls = 0;
const windowOf = (used: number) => ({
  primary_window: { used_percent: used, reset_after_seconds: 60 },
});
globalThis.fetch = (async () => {
  calls++;
  return new Response(
    JSON.stringify({
      rate_limit: windowOf(10),
      additional_rate_limits: [{ limit_name: "spark", rate_limit: windowOf(5) }],
    }),
    { status: 200, headers: { "content-type": "application/json" } }
  );
}) as typeof fetch;

const conn = (i: number, model: string) => ({ accessToken: "example-access-" + i, model });
const fill = async (i: number) => {
  await codex.fetchCodexQuota(`conn-${i}`, conn(i, "gpt-5-codex"));
  await codex.fetchCodexQuota(`conn-${i}`, conn(i, "gpt-5.3-codex-spark"));
};

// 100 accounts, two scopes each: the cache is full (200). The last account is filled with a
// clock 61 s behind, so its entries are past the 60 s lifetime and its next lookup refreshes.
const realNow = Date.now;
for (let i = 0; i < 99; i++) await fill(i);
Date.now = () => realNow() - 61_000;
await fill(99);
Date.now = realNow;

const beforeRefresh = calls;
await codex.fetchCodexQuota("conn-99", conn(99, "gpt-5-codex"));
check(
  "the stale entry is fetched again",
  calls === beforeRefresh + 1,
  `${calls - beforeRefresh} calls`
);

const before = calls;
await codex.fetchCodexQuota("conn-0", conn(0, "gpt-5-codex"));
check(
  "refreshing it keeps the oldest other account cached",
  calls === before,
  `${calls - before} extra usage calls for an account that was cached`
);

console.log(failed ? `${failed} failed` : "all passed");
process.exit(failed ? 1 : 0);
