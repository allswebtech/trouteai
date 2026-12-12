// Management API fixes of the 1.2.0 update, in-process, no server:
// - the opt-in schedulers (banked-reset auto-apply, Codex reset-credit auto-spend) follow a
//   settings save at once, and a failure there never fails the save;
// - a failed connection test sets a short cooldown but never shortens a longer live one;
// - the OpenAPI "Try It" proxy only targets this server's own listener and its API paths;
// - the combo health autopilot reads includeHealthy / includeActions as real booleans.
// Run from the repository root:
//   sh tests/checks/run.sh check-api-mgmt-pass2.mts
import fs from "node:fs";

const write = (line: string) => process.stdout.write(line + "\n");
for (const k of ["log", "info", "warn", "debug", "error"] as const) console[k] = () => {};
let failed = 0;
const check = (name: string, ok: boolean, detail = "") => {
  if (!ok) failed++;
  write(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`);
};

// ── Opt-in schedulers ──────────────────────────────────────────────────────────────────────
const { syncOptInSchedulers } = await import("../../src/app/api/settings/optInSchedulers.ts");

function fakeControls(opts: { throwOnStart?: boolean } = {}) {
  const calls: string[] = [];
  return {
    calls,
    controls: {
      async isBankedResetAutoApplyOn(raw: unknown) {
        return (raw as { enabled?: unknown } | undefined)?.enabled === true;
      },
      async startBankedResetAutoApply() {
        if (opts.throwOnStart) throw new Error("boom");
        calls.push("banked:start");
      },
      async stopBankedResetAutoApply() {
        calls.push("banked:stop");
      },
      async startCodexResetCreditAutospend() {
        calls.push("credits:start");
      },
    },
  };
}

{
  const f = fakeControls();
  await syncOptInSchedulers(
    { bankedResetAutoApply: { enabled: false } },
    { bankedResetAutoApply: { enabled: true } },
    f.controls
  );
  check(
    "banked reset: switched on starts the scheduler",
    f.calls.join() === "banked:start",
    f.calls.join()
  );
}
{
  const f = fakeControls();
  await syncOptInSchedulers(
    { bankedResetAutoApply: { enabled: true } },
    { bankedResetAutoApply: { enabled: false } },
    f.controls
  );
  check("banked reset: switched off stops it", f.calls.join() === "banked:stop", f.calls.join());
}
{
  const f = fakeControls();
  const same = { bankedResetAutoApply: { enabled: true, hours: 4 } };
  await syncOptInSchedulers(same, structuredClone(same), f.controls);
  check("an unrelated save touches no scheduler", f.calls.length === 0, f.calls.join());
}
{
  const f = fakeControls();
  await syncOptInSchedulers({}, {}, f.controls);
  check("empty settings on both sides: nothing happens", f.calls.length === 0, f.calls.join());
}
{
  const f = fakeControls();
  await syncOptInSchedulers(
    { codexSpendExpiringResetCredits: { enabled: false } },
    { codexSpendExpiringResetCredits: { enabled: true } },
    f.controls
  );
  check(
    "credit auto-spend: switched on starts it",
    f.calls.join() === "credits:start",
    f.calls.join()
  );
}
{
  const f = fakeControls();
  await syncOptInSchedulers(
    { codexSpendExpiringResetCredits: { enabled: true } },
    { codexSpendExpiringResetCredits: { enabled: true } },
    f.controls
  );
  check("credit auto-spend: already on is not started again", f.calls.length === 0, f.calls.join());
}
{
  const f = fakeControls();
  await syncOptInSchedulers(
    { codexSpendExpiringResetCredits: { enabled: "yes" } },
    { codexSpendExpiringResetCredits: { enabled: "yes" } },
    f.controls
  );
  check(
    "credit auto-spend: a malformed value starts nothing",
    f.calls.length === 0,
    f.calls.join()
  );
}
{
  const f = fakeControls({ throwOnStart: true });
  let threw = false;
  try {
    await syncOptInSchedulers(
      { bankedResetAutoApply: undefined },
      { bankedResetAutoApply: { enabled: true } },
      f.controls
    );
  } catch {
    threw = true;
  }
  check("a scheduler that fails to start never fails the save", !threw);
}
{
  const source = fs.readFileSync("src/app/api/settings/route.ts", "utf8");
  const write = source.indexOf("await updateSettings(body");
  const sync = source.indexOf("await syncOptInSchedulers(beforeSnapshot");
  check("the settings route switches the schedulers after the write", write > 0 && sync > write);
  const wakeups = fs.readFileSync("src/app/api/settings/codex-wakeups/route.ts", "utf8");
  check(
    "the wake-up route switches its scheduler after a save and a delete",
    (wakeups.match(/syncWakeupScheduler\(\);/g) ?? []).length === 2 &&
      /startCodexWakeups\(\)/.test(wakeups) &&
      /stopCodexWakeups\(\)/.test(wakeups)
  );
}

// ── Connection test cooldown ───────────────────────────────────────────────────────────────
const { persistConnectionTestHealth } =
  await import("../../src/app/api/providers/[id]/test/connectionTestHealth.ts");

async function failedProbe(rateLimitedUntil: string | null, code = "upstream_error") {
  let saved: Record<string, unknown> = {};
  await persistConnectionTestHealth({
    connectionId: "conn-1",
    provider: "openai",
    connection: { rateLimitedUntil },
    latest: { providerSpecificData: {} },
    result: { valid: false, error: "Connection test failed", statusCode: 500 },
    diagnosis: { type: "upstream_error", source: "upstream", code },
    operatorDisabled: false,
    clearErrorState: false,
    now: new Date().toISOString(),
    persist: async (_id: string, update: Record<string, unknown>) => {
      saved = update;
      return null;
    },
  });
  return saved;
}

{
  const weekly = new Date(Date.now() + 7 * 24 * 3600 * 1000).toISOString();
  const saved = await failedProbe(weekly);
  check(
    "a failed probe keeps a longer live cooldown",
    saved.rateLimitedUntil === weekly,
    String(saved.rateLimitedUntil)
  );
}
{
  const before = Date.now();
  const saved = await failedProbe(null);
  const until = Date.parse(String(saved.rateLimitedUntil));
  check(
    "a failed probe with no cooldown sets about 30 s",
    until >= before + 29_000 && until <= Date.now() + 31_000,
    String(saved.rateLimitedUntil)
  );
}
{
  const expired = new Date(Date.now() - 60_000).toISOString();
  const before = Date.now();
  const saved = await failedProbe(expired);
  const until = Date.parse(String(saved.rateLimitedUntil));
  check(
    "an elapsed cooldown is replaced by the short one",
    until >= before + 29_000,
    String(saved.rateLimitedUntil)
  );
}
{
  const before = Date.now();
  const saved = await failedProbe("not a date");
  const until = Date.parse(String(saved.rateLimitedUntil));
  check(
    "a malformed stored cooldown gives the short one",
    until >= before + 29_000,
    String(saved.rateLimitedUntil)
  );
}
{
  const live = new Date(Date.now() + 3600_000).toISOString();
  const saved = await failedProbe(live, "banned");
  check(
    "a terminal failure keeps the stored cooldown as is",
    saved.rateLimitedUntil === live,
    String(saved.rateLimitedUntil)
  );
}

{
  const route = fs.readFileSync("src/app/api/providers/[id]/test/route.ts", "utf8");
  check(
    "background sweeps write no call-log row",
    /if \(!hideLogs && options\.background !== true\)/.test(route) &&
      /background\?: boolean;/.test(route)
  );
  check("the test route has no cloud sync", !/syncToCloud|isCloudEnabled|cloudSync/.test(route));
}

// ── Try It target ──────────────────────────────────────────────────────────────────────────
const { buildTryTargetUrl } = await import("../../src/app/api/openapi/try/tryTarget.ts");
const base = "http://127.0.0.1:20201";
check(
  "an API path goes to the own listener",
  buildTryTargetUrl("/api/health", base)?.href === `${base}/api/health`
);
check(
  "a /v1 path is allowed",
  buildTryTargetUrl("/v1/models?x=1", base)?.href === `${base}/v1/models?x=1`
);
check(
  "a dot segment out of the API is refused",
  buildTryTargetUrl("/api/../dashboard", base) === null
);
check(
  "an encoded dot segment is refused",
  buildTryTargetUrl("/api/%2e%2e/dashboard", base) === null
);
check(
  "a backslash host trick stays on the own origin",
  buildTryTargetUrl("/\\evil.example/api/x", base) === null
);
check("a path outside the API is refused", buildTryTargetUrl("/dashboard", base) === null);
check(
  "a base path is kept",
  buildTryTargetUrl("/api/health", `${base}/gw`)?.href === `${base}/gw/api/health`
);
check("a base path is not escaped", buildTryTargetUrl("/../api/health", `${base}/gw`) === null);
{
  const route = fs.readFileSync("src/app/api/openapi/try/route.ts", "utf8");
  check(
    "the Try It route is refused to remote callers and drops x-trouteai- headers",
    /getRequestPeerLocality\(request\) === "remote"/.test(route) &&
      /startsWith\("x-trouteai-"\)/.test(route) &&
      !/nextUrl\?\.origin/.test(route)
  );
}

// ── Combo health autopilot query ───────────────────────────────────────────────────────────
{
  const source = fs.readFileSync("src/app/api/usage/combo-health-autopilot/route.ts", "utf8");
  check(
    "includeHealthy / includeActions default to booleans (a string default would be truthy)",
    /\.default\(false\)/.test(source) &&
      /\.default\(true\)/.test(source) &&
      !/\.default\("(true|false)"\)/.test(source)
  );
}

write(failed ? `${failed} failed` : "all passed");
process.exit(failed ? 1 : 0);
