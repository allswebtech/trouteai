// A Claude account's 403 that is about the request (not "the organization is disabled") keeps the
// account as it was: with model lockout or provider cooldown switched on, a combo that is not
// round-robin must not lock that account out as "quota exhausted" or cool it down for later
// requests. A 403 that says the organization is disabled still locks it. In-process, a priority
// combo of two made-up Claude API-key accounts and a stand-in upstream.
//
//   DATA_DIR=$(mktemp -d) npx tsx --tsconfig tsconfig.json tests/checks/check-w2-combo-403.mts
import { handleComboChat } from "../../open-sse/services/combo.ts";
import * as semaphore from "../../open-sse/services/rateLimitSemaphore.ts";
import * as sticky from "../../open-sse/services/combo/sessionStickiness.ts";
import { clearAllModelLockouts, getModelLockoutInfo } from "../../open-sse/services/accountFallback.ts";
import { resetPacing } from "../../open-sse/services/combo/roundRobinWaits.ts";
import {
  clearCooldownState,
  isProviderInCooldown,
} from "../../open-sse/services/providerCooldownTracker.ts";

let failed = 0;
const check = (name: string, ok: boolean, detail = "") => {
  if (!ok) failed++;
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`);
};
const quiet = { info() {}, warn() {}, debug() {}, error() {} };
sticky.__setStickinessHeadroomFetcherForTests(async () => undefined);
sticky.__setStickinessConnectionFetcherForTests(async () => ({}));
sticky.__setStickinessQuotaCheckerForTests(() => false);

const PROVIDER = "anthropic";
const RAW = "claude-sonnet-4-5";
const MODEL = `${PROVIDER}/${RAW}`;
const calls: string[] = [];
let alphaMessage = "";

async function handleSingleModel(
  _body: Record<string, unknown>,
  modelStr: string,
  target: { connectionId?: string }
) {
  const account = String(target?.connectionId ?? "none");
  calls.push(account);
  if (account === "alpha" && alphaMessage) {
    return new Response(
      JSON.stringify({ type: "error", error: { type: "permission_error", message: alphaMessage } }),
      {
        status: 403,
        headers: { "content-type": "application/json", "x-trouteai-selected-connection-id": account },
      }
    );
  }
  return new Response(
    JSON.stringify({
      id: "m",
      type: "message",
      role: "assistant",
      model: modelStr,
      content: [{ type: "text", text: "ok" }],
      stop_reason: "end_turn",
      usage: { input_tokens: 1, output_tokens: 1 },
    }),
    {
      status: 200,
      headers: { "content-type": "application/json", "x-trouteai-selected-connection-id": account },
    }
  );
}

function send(
  n: number,
  opts: { lockout: boolean; cooldown: boolean; strategy?: string } = {
    lockout: true,
    cooldown: false,
  }
) {
  const strategy = opts.strategy ?? "priority";
  const name = strategy === "priority" ? "claude-pair" : "claude-ring";
  return handleComboChat({
    body: { model: name, messages: [{ role: "user", content: `request ${n}` }], stream: false },
    combo: {
      name,
      strategy,
      models: ["alpha", "bravo"].map((id, i) => ({
        id: `${name}-${i}`,
        kind: "model",
        model: MODEL,
        providerId: PROVIDER,
        connectionId: id,
      })),
      config: { maxRetries: 0 },
    },
    handleSingleModel: handleSingleModel as never,
    isModelAvailable: (async () => true) as never,
    log: quiet,
    settings: {
      disableSessionStickiness: true,
      promptCacheAffinityEnabled: false,
      resilienceSettings: { providerCooldown: { enabled: opts.cooldown } },
      modelLockout: { enabled: opts.lockout, errorCodes: [403, 429] },
    },
    allCombos: [],
    signal: null,
  } as never) as Promise<Response>;
}

const reset = () => {
  calls.length = 0;
  semaphore.resetAll();
  sticky.clearAllStickyBindings();
  clearAllModelLockouts();
  clearCooldownState();
  resetPacing();
};

// 1. A 403 about the request: the next account answers, and alpha is asked again next time.
{
  reset();
  alphaMessage = "This request is not allowed for this model";
  const first = await send(1);
  const lock = getModelLockoutInfo(PROVIDER, "alpha", RAW);
  check(
    "a 403 about the request: the next account answers it",
    first.status === 200 && calls.join(",") === "alpha,bravo",
    `${first.status}; ${calls.join(",")}`
  );
  check(
    "a 403 about the request: the account is not locked out",
    !lock || !(lock.remainingMs > 0),
    lock ? `${lock.reason} for ${Math.round(lock.remainingMs / 1000)} s` : "no lock"
  );
  alphaMessage = "";
  calls.length = 0;
  const second = await send(2);
  check(
    "a 403 about the request: the next request asks that account again",
    second.status === 200 && calls[0] === "alpha",
    `${second.status}; ${calls.join(",")}`
  );
}

// 2. A 403 that says the organization is disabled: the account is still locked out.
{
  reset();
  alphaMessage = "This organization has been disabled.";
  const first = await send(3);
  const lock = getModelLockoutInfo(PROVIDER, "alpha", RAW);
  check(
    "a 403 for a disabled organization: the next account answers it",
    first.status === 200 && calls.join(",") === "alpha,bravo",
    `${first.status}; ${calls.join(",")}`
  );
  check(
    "a 403 for a disabled organization: the account is locked out as before",
    !!lock && lock.remainingMs > 0,
    lock ? `${lock.reason} for ${Math.round(lock.remainingMs / 1000)} s` : "no lock"
  );
  alphaMessage = "";
  calls.length = 0;
  await send(4);
  check(
    "a 403 for a disabled organization: the next request skips that account",
    calls.join(",") === "bravo",
    calls.join(",")
  );
}

// 3. Provider cooldown switched on, model lockout off: a 403 about the request does not cool the
// account down either, so the next request asks it again.
{
  reset();
  alphaMessage = "This request is not allowed for this model";
  const first = await send(5, { lockout: false, cooldown: true });
  alphaMessage = "";
  calls.length = 0;
  const second = await send(6, { lockout: false, cooldown: true });
  check(
    "provider cooldown on, a 403 about the request: the next request asks that account again",
    first.status === 200 && second.status === 200 && calls[0] === "alpha",
    `${first.status}, ${second.status}; ${calls.join(",")}`
  );
}

// 4. Round-robin, provider cooldown switched on: a 403 about the request does not cool the
// account down, while a 403 for a disabled organization still does.
{
  const cooldownSettings = { providerCooldown: { enabled: true } } as never;
  reset();
  alphaMessage = "This request is not allowed for this model";
  const first = await send(7, { lockout: false, cooldown: true, strategy: "round-robin" });
  const cooled = isProviderInCooldown(PROVIDER, "alpha", cooldownSettings);
  check(
    "round-robin, provider cooldown on, a 403 about the request: the account is not cooled down",
    first.status !== 0 && !cooled,
    `${first.status}; ${calls.join(",")}; ${cooled ? "cooled down" : "not cooled"}`
  );
  reset();
  alphaMessage = "This organization has been disabled.";
  const second = await send(8, { lockout: false, cooldown: true, strategy: "round-robin" });
  const cooledToo = isProviderInCooldown(PROVIDER, "alpha", cooldownSettings);
  check(
    "round-robin, provider cooldown on, a 403 for a disabled organization: the account is cooled down",
    second.status === 200 && cooledToo,
    `${second.status}; ${calls.join(",")}; ${cooledToo ? "cooled down" : "not cooled"}`
  );
  alphaMessage = "";
}

console.log(failed === 0 ? "all passed" : `${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
