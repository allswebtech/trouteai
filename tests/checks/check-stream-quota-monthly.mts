// A Claude 429 that names a "monthly spend limit" (the extra-usage cap) is a long-window
// subscription quota, so it parks the connection for the subscription cooldown instead of
// being retried every request. The phrase is provider-scoped to claude: another upstream
// may use "spend limit" wording for a short throttle. Fake text only; no network.
//   sh tests/checks/run.sh check-stream-quota-monthly.mts
for (const level of ["log", "info", "debug", "warn", "error"] as const) console[level] = () => {};
const { isSubscriptionQuotaText } = await import("../../open-sse/services/quotaTextCooldowns.ts");

let failed = 0;
const check = (name: string, ok: boolean, detail = "") => {
  if (!ok) failed++;
  process.stdout.write(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}\n`);
};
const lc = (s: string) => s.toLowerCase();

check(
  "claude monthly spend limit → subscription quota",
  isSubscriptionQuotaText(
    lc("You have reached your monthly spend limit for this organization."),
    "claude"
  ) === true
);
check(
  "non-claude monthly spend limit is not treated as subscription quota",
  isSubscriptionQuotaText(lc("monthly spend limit reached"), "openai") === false
);
check(
  "existing claude rate-limit phrase still classified",
  isSubscriptionQuotaText(
    lc("This request would exceed your account's rate limit"),
    "claude"
  ) === true
);
check(
  "generic usage-limit phrase unaffected",
  isSubscriptionQuotaText(lc("usage limit reached"), "claude") === true
);

process.stdout.write(failed === 0 ? "PASS  all\n" : `FAIL  ${failed} case(s)\n`);
process.exit(failed === 0 ? 0 : 1);
