// A combo step that gets a 429 takes the provider's Retry-After or X-RateLimit-Reset header as
// the wait (checkFallbackError), and with model lockout on it locks the model on that account
// for exactly that long. The waits read from an error text are held to 30 days, so a broken or
// hostile upstream cannot lock a model for ever; the header waits had no such ceiling. An
// epoch time in milliseconds sent as Retry-After locked the model for about 57 000 years, and
// a still larger value made the next credential pick for that model throw "Invalid time value"
// (the lock end is past the last date a Date can hold). The header waits are now held to the
// same 30 days. In-process: the calls are the ones of combo.ts, fetch is a stub.
//
//   DATA_DIR=$(mktemp -d) npx tsx --tsconfig tsconfig.json tests/checks/check-w2-retry-header-cap.mts
import { createProviderConnection } from "../../src/lib/db/providers.ts";
import { getProviderCredentials } from "../../src/sse/services/auth.ts";
import { resolveModelLockoutSettings } from "../../src/lib/resilience/modelLockoutSettings.ts";
import {
  checkFallbackError,
  classifyLockoutReason,
  getProviderProfile,
  getModelLockoutInfo,
  recordModelLockoutFailure,
  selectLockoutCooldownMs,
} from "../../open-sse/services/accountFallback.ts";

const write = (line: string) => process.stdout.write(line + "\n");
for (const k of ["log", "info", "warn", "debug", "error"] as const) console[k] = () => {};

let failed = 0;
function check(name: string, ok: boolean, detail = "") {
  if (!ok) failed++;
  write(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`);
}

const outside: string[] = [];
globalThis.fetch = (async (input: RequestInfo | URL) => {
  outside.push(String(input instanceof Request ? input.url : input));
  return new Response("not here", { status: 404 });
}) as typeof fetch;

const DAY_MS = 24 * 60 * 60 * 1000;
const provider = "openai";
const profile = getProviderProfile(provider);
const mlSettings = resolveModelLockoutSettings({ modelLockout: { enabled: true } });

// What combo.ts does with a failed step (the fallback decision, then the model lockout).
function failStep(connectionId: string, model: string, headers: Headers) {
  const fallbackResult = checkFallbackError(429, "", 0, null, provider, headers, profile, null);
  const lockoutHintMs =
    fallbackResult.usedUpstreamRetryHint === true
      ? fallbackResult.cooldownMs
      : (fallbackResult.quotaResetHintMs ?? 0);
  recordModelLockoutFailure(
    provider,
    connectionId,
    model,
    classifyLockoutReason(429),
    429,
    mlSettings.baseCooldownMs,
    profile,
    {
      exactCooldownMs: selectLockoutCooldownMs(lockoutHintMs, mlSettings),
      maxCooldownMs: mlSettings.maxCooldownMs,
      exactCooldownIsUpstreamReset: lockoutHintMs > mlSettings.baseCooldownMs,
    }
  );
  return fallbackResult;
}

const mk = async (name: string) =>
  (await createProviderConnection({
    provider,
    authType: "apikey",
    name,
    apiKey: ["example", "key", name].join("-"),
    isActive: true,
  } as never)) as { id: string };

// A value past the last date: the only account of the provider is locked for the model, so
// the next pick for that model has to tell when it is free again.
const alpha = await mk("alpha");
const huge = failStep(alpha.id, "example-model-a", new Headers({ "retry-after": "9000000000000" }));
check(
  "a Retry-After past the last date is held to 30 days",
  huge.cooldownMs > 0 && huge.cooldownMs <= 30 * DAY_MS,
  `${Math.round(huge.cooldownMs / DAY_MS)} days`
);
let picked: unknown;
let thrown = "";
try {
  picked = await getProviderCredentials(provider, null, null, "example-model-a");
} catch (err) {
  thrown = err instanceof Error ? err.message : String(err);
}
check(
  "the next pick for the locked model answers instead of throwing",
  !thrown && (picked as { allRateLimited?: boolean } | null)?.allRateLimited === true,
  thrown || JSON.stringify(picked)?.slice(0, 120)
);

// An epoch time in milliseconds sent as a count of seconds.
const beta = await mk("beta");
const epochMs = String(Date.UTC(2026, 11, 6));
const far = failStep(beta.id, "example-model-b", new Headers({ "retry-after": epochMs }));
check(
  "a Retry-After of an epoch time in milliseconds is held to 30 days",
  far.cooldownMs > 0 && far.cooldownMs <= 30 * DAY_MS,
  `${Math.round(far.cooldownMs / DAY_MS)} days`
);

// An X-RateLimit-Reset far in the future (epoch milliseconds).
const gamma = await mk("gamma");
const reset = failStep(
  gamma.id,
  "example-model-c",
  new Headers({ "x-ratelimit-reset": "99999999999999" })
);
check(
  "an X-RateLimit-Reset past any real wait is held to 30 days",
  reset.cooldownMs > 0 && reset.cooldownMs <= 30 * DAY_MS,
  `${Math.round(reset.cooldownMs / DAY_MS)} days`
);

// A real wait is taken as it came, as before.
const delta = await mk("delta");
const near = failStep(delta.id, "example-model-d", new Headers({ "retry-after": "600" }));
const info = getModelLockoutInfo(provider, delta.id, "example-model-d");
check(
  "a Retry-After of 600 s still locks the model for 600 s",
  near.cooldownMs > 599_000 &&
    near.cooldownMs <= 600_000 &&
    (info?.remainingMs ?? 0) > 598_000 &&
    (info?.remainingMs ?? 0) <= 600_000,
  `${near.cooldownMs} ms, ${info?.remainingMs} ms left`
);

check("nothing went to the network", outside.length === 0, outside.join(", "));

write(failed ? `${failed} failed` : "all passed");
process.exit(failed ? 1 : 0);
