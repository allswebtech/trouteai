// The opt-in background jobs follow their switch without a restart: a settings write that turns
// banked-reset auto-apply or the Codex reset-credit auto-spend on starts its timer, turning
// banked-reset off stops it, and the Codex wake-up scheduler runs while a task is switched on and
// stops with the last one. Also: the upstream-proxy settings save on a fresh database (no column
// of the removed Dario backend is written), and the brought-back stores (prompt templates, CLI
// access tokens, registered keys, CLI tool state, auto-routing counts) work on a fresh database.
// In-process, no server:
//   DATA_DIR=$(mktemp -d) npx tsx --tsconfig tsconfig.json tests/checks/check-db-opt-in-jobs.mts
// Registered keys are stored by a keyed id under the install key, which needs API_KEY_SECRET.
process.env.API_KEY_SECRET ||= "fake-check-secret-0000000000000000";

let failed = 0;
const check = (name: string, ok: boolean, detail = "") => {
  if (!ok) failed++;
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`);
};
const errText = (error: unknown) => (error instanceof Error ? error.message : String(error));

// Count the interval timers by period: a started job holds one, a stopped job none.
const live = new Map<unknown, number>();
const realSetInterval = globalThis.setInterval;
const realClearInterval = globalThis.clearInterval;
globalThis.setInterval = ((fn: () => void, ms?: number, ...rest: unknown[]) => {
  const timer = realSetInterval(fn, ms, ...rest);
  live.set(timer, ms ?? 0);
  return timer;
}) as typeof setInterval;
globalThis.clearInterval = ((timer?: Parameters<typeof clearInterval>[0]) => {
  live.delete(timer);
  realClearInterval(timer);
}) as typeof clearInterval;
const timers = (ms: number) => [...live.values()].filter((value) => value === ms).length;
const settle = async (ok: () => boolean) => {
  for (let i = 0; i < 100 && !ok(); i++) await new Promise((resolve) => setTimeout(resolve, 50));
  return ok();
};

const { updateSettings } = await import("../../src/lib/db/settings.ts");
const { BANKED_RESET_TICK_INTERVAL_MS } = await import(
  "../../src/lib/services/bankedResetAutoApply.ts"
);
const { CODEX_AUTOSPEND_TICK_INTERVAL_MS } = await import(
  "../../src/lib/services/codexResetCreditAutospend.ts"
);
const { CODEX_WAKEUP_TICK_INTERVAL_MS } = await import("../../src/lib/services/codexWakeups.ts");
const wakeups = await import("../../src/lib/db/codexWakeups.ts");

// Banked-reset auto-apply.
const bankedBefore = timers(BANKED_RESET_TICK_INTERVAL_MS);
await updateSettings({ theme: "dark" });
check(
  "a write that does not name a job switch starts no job",
  timers(BANKED_RESET_TICK_INTERVAL_MS) === bankedBefore
);
await updateSettings({ bankedResetAutoApply: { enabled: true } });
check(
  "turning banked-reset auto-apply on starts its timer",
  await settle(() => timers(BANKED_RESET_TICK_INTERVAL_MS) === bankedBefore + 1)
);
await updateSettings({ bankedResetAutoApply: { enabled: true } });
check(
  "turning it on twice keeps one timer",
  timers(BANKED_RESET_TICK_INTERVAL_MS) === bankedBefore + 1
);
await updateSettings({ bankedResetAutoApply: { enabled: false } });
check(
  "turning it off stops the timer",
  await settle(() => timers(BANKED_RESET_TICK_INTERVAL_MS) === bankedBefore)
);
await updateSettings({ bankedResetAutoApply: "not an object" });
check(
  "a malformed value counts as off",
  timers(BANKED_RESET_TICK_INTERVAL_MS) === bankedBefore
);

// Codex reset-credit auto-spend.
const spendBefore = timers(CODEX_AUTOSPEND_TICK_INTERVAL_MS);
await updateSettings({ codexSpendExpiringResetCredits: { enabled: false } });
check(
  "auto-spend switched off starts nothing",
  timers(CODEX_AUTOSPEND_TICK_INTERVAL_MS) === spendBefore
);
await updateSettings({ codexSpendExpiringResetCredits: { enabled: true } });
check(
  "turning auto-spend on starts its timer",
  await settle(() => timers(CODEX_AUTOSPEND_TICK_INTERVAL_MS) === spendBefore + 1)
);
await updateSettings({ codexSpendExpiringResetCredits: { enabled: true } });
check(
  "turning auto-spend on twice keeps one timer",
  timers(CODEX_AUTOSPEND_TICK_INTERVAL_MS) === spendBefore + 1
);
await updateSettings({ codexSpendExpiringResetCredits: { enabled: false } });
check(
  "turning auto-spend off stops its timer",
  await settle(() => timers(CODEX_AUTOSPEND_TICK_INTERVAL_MS) === spendBefore)
);
await updateSettings({ codexSpendExpiringResetCredits: { enabled: true } });
check(
  "turning it on again starts one timer",
  await settle(() => timers(CODEX_AUTOSPEND_TICK_INTERVAL_MS) === spendBefore + 1)
);
await updateSettings({ codexSpendExpiringResetCredits: null });
check(
  "a missing auto-spend value counts as off",
  await settle(() => timers(CODEX_AUTOSPEND_TICK_INTERVAL_MS) === spendBefore)
);

// Codex wake-ups.
const wakeBefore = timers(CODEX_WAKEUP_TICK_INTERVAL_MS);
const later = new Date(Date.now() + 24 * 3600_000).toISOString();
const input = (enabled: boolean) => ({
  name: "morning",
  connectionIds: ["conn-1"],
  enabled,
  schedule: { kind: "interval" as const, minutes: 60 },
});
let taskId = "";
try {
  taskId = wakeups.createCodexWakeupTask(input(false), later).id;
  await new Promise((resolve) => setTimeout(resolve, 200));
  check(
    "a switched-off wake-up task starts no scheduler",
    timers(CODEX_WAKEUP_TICK_INTERVAL_MS) === wakeBefore
  );
  wakeups.updateCodexWakeupTask(taskId, input(true), later);
  check(
    "switching the task on starts the scheduler",
    await settle(() => timers(CODEX_WAKEUP_TICK_INTERVAL_MS) === wakeBefore + 1)
  );
  const second = wakeups.createCodexWakeupTask(input(true), later).id;
  await new Promise((resolve) => setTimeout(resolve, 200));
  check(
    "a second task keeps one scheduler",
    timers(CODEX_WAKEUP_TICK_INTERVAL_MS) === wakeBefore + 1
  );
  wakeups.deleteCodexWakeupTask(second);
  await new Promise((resolve) => setTimeout(resolve, 200));
  check(
    "removing one of two keeps the scheduler",
    timers(CODEX_WAKEUP_TICK_INTERVAL_MS) === wakeBefore + 1
  );
  wakeups.deleteCodexWakeupTask(taskId);
  check(
    "removing the last switched-on task stops the scheduler",
    await settle(() => timers(CODEX_WAKEUP_TICK_INTERVAL_MS) === wakeBefore)
  );
} catch (error) {
  check("the wake-up task writes work", false, errText(error));
}

// Upstream proxy settings without the removed Dario backend.
try {
  const proxy = await import("../../src/lib/db/upstreamProxy.ts");
  const saved = await proxy.upsertUpstreamProxyConfig({ providerId: "claude", mode: "fallback" });
  check("an upstream-proxy setting saves on a fresh database", saved?.mode === "fallback");
  check("it has no fallback-backend field", saved !== null && !("fallbackBackend" in saved));
  const chain = await proxy.getFallbackChainForProvider("claude");
  check(
    "fallback mode tries the provider, then CLIProxyAPI",
    chain.map((leg) => leg.executor).join(",") === "native,cliproxyapi"
  );
  await proxy.updateUpstreamProxyConfig("claude", { mode: "native" });
  check(
    "an update saves",
    (await proxy.getFallbackChainForProvider("claude")).map((leg) => leg.executor).join(",") ===
      "native"
  );
} catch (error) {
  check("the upstream-proxy settings save", false, errText(error));
}

// The brought-back stores on a fresh database.
try {
  const prompts = await import("../../src/lib/db/prompts.ts");
  prompts.savePrompt("greet", "Hello {{name}}");
  prompts.savePrompt("greet", "Hi {{name}}");
  check("a prompt template keeps its versions", prompts.listPromptVersions("greet").length === 2);
  check(
    "the newest version is the active one",
    prompts.getActivePrompt("greet")?.content === "Hi {{name}}"
  );
  check("an unknown template is null", prompts.getActivePrompt("missing") === null);
} catch (error) {
  check("prompt templates work", false, errText(error));
}
try {
  const tokens = await import("../../src/lib/db/accessTokens.ts");
  const { record, secret } = tokens.createAccessToken({ name: "ci", scope: "write" });
  check("an access token is verified by its secret", tokens.verifyAccessToken(secret)?.id === record.id);
  check("a wrong secret is not", tokens.verifyAccessToken(`${secret}x`) === null);
  check("no secret is not", tokens.verifyAccessToken(null) === null);
  tokens.revokeAccessToken(record.id);
  check("a revoked token is not", tokens.verifyAccessToken(secret) === null);
} catch (error) {
  check("CLI access tokens work", false, errText(error));
}
try {
  const keys = await import("../../src/lib/db/registeredKeys.ts");
  const issued = keys.issueRegisteredKey({ name: "shop", idempotencyKey: "one" });
  check("a registered key is issued", "rawKey" in issued && typeof issued.rawKey === "string");
  if ("rawKey" in issued) {
    check("and validated by its value", keys.validateRegisteredKey(issued.rawKey)?.id === issued.id);
    keys.revokeRegisteredKey(issued.id);
    check("a revoked key is not valid", keys.validateRegisteredKey(issued.rawKey) === null);
  }
} catch (error) {
  check("registered keys work", false, errText(error));
}
try {
  const cli = await import("../../src/lib/db/cliToolState.ts");
  cli.saveCliToolLastConfigured("claude");
  check("a CLI tool's last set-up time is kept", typeof cli.getCliToolLastConfigured("claude") === "string");
  const usage = await import("../../src/lib/db/usageLogs.ts");
  check("auto-routing counts on an empty log are zero", usage.getAutoRoutingTotalCount().count === 0);
} catch (error) {
  check("CLI tool state and auto-routing counts work", false, errText(error));
}

process.exit(failed ? 1 : 0);
