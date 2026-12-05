// When a key has used its quota share, chatCore refused the request with a bare Response, where
// every other early return hands its caller a result ({ success, status, error, response }).
// By reading src/sse/handlers/chat.ts (not run here): the caller then took the Response's status
// 429 for an upstream failure with no message, cooled the account (markAccountUnavailable), and
// with no other account left handed on `result.response`, which a bare Response does not have. The
// refusal is now a result: the client gets the same 429 with the reason and Retry-After, and the
// caller reads it as "not sent", so it tries another account as before and cools nothing.
// A temporary data folder holds one pool with a model cap that is used up; fetch refuses, so
// nothing is sent anywhere. Run from the repository root:
//   sh tests/checks/run.sh check-g8-quota-block.mts
for (const level of ["log", "info", "debug", "warn", "error"] as const) console[level] = () => {};
const { handleChatCore } = await import("../../open-sse/handlers/chatCore.ts");
const { initTranslators } = await import("../../open-sse/translator/index.ts");
const { createPool, upsertAllocations } = await import("../../src/lib/db/quotaPools.ts");
const { setModelCap } = await import("../../src/lib/db/quotaModelCaps.ts");
const { getQuotaStore } = await import("../../src/lib/quota/storeFactory.ts");
await initTranslators();

let failed = 0;
const check = (name: string, ok: boolean, detail = "") => {
  if (!ok) failed++;
  process.stdout.write(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}\n`);
};

let fetched = 0;
globalThis.fetch = (async () => {
  fetched++;
  throw new Error("no network in this check");
}) as never;

const KEY_ID = "key-quota-check";
const CONNECTION_ID = "conn-quota-check";
const MODEL = "claude-sonnet-5";
const pool = createPool({ connectionId: CONNECTION_ID, name: "quota check" });
upsertAllocations(pool.id, [{ apiKeyId: KEY_ID, weight: 100, policy: "hard" }]);
setModelCap({ poolId: pool.id, apiKeyId: KEY_ID, model: MODEL, capValue: 1, capUnit: "requests" });
const store = await getQuotaStore();
await store.consume(KEY_ID, { poolId: `${pool.id}:model:${MODEL}`, unit: "requests", window: "hourly" }, 5);

const body = { model: MODEL, max_tokens: 100, stream: false, messages: [{ role: "user", content: "hello" }] };
const quiet = { info() {}, warn() {}, debug() {}, error() {} };
const result: any = await handleChatCore({
  body: structuredClone(body),
  modelInfo: { provider: "kiro", model: MODEL },
  credentials: {
    connectionId: CONNECTION_ID,
    accessToken: "fake-access-token",
    providerSpecificData: { profileArn: "arn:aws:codewhisperer:us-east-1:000000000000:profile/TEST" },
  },
  connectionId: CONNECTION_ID,
  apiKeyInfo: { id: KEY_ID },
  clientRawRequest: { endpoint: "/v1/messages", body, headers: {} },
  log: quiet,
} as never);

check("the refusal is a result, not a bare Response", !(result instanceof Response), result?.constructor?.name);
check("the result says it failed", result?.success === false, String(result?.success));
check("the result's status is 429", result?.status === 429, String(result?.status));
check("the result carries the client's response", result?.response instanceof Response);
check("the client's response is a 429", result?.response?.status === 429, String(result?.response?.status));
const text = result?.response instanceof Response ? await result.response.text() : "";
check("the client reads the reason", text.includes("Model cap reached for your API key"), text.slice(0, 160));
check("the result's error is the reason", String(result?.error).includes("Model cap reached"), String(result?.error));
// chat.ts reads RATE_LIMIT_COOLDOWN as "not sent": another account is tried, nothing is cooled.
check("the caller is told it was not sent (no cooldown)", result?.errorCode === "RATE_LIMIT_COOLDOWN", String(result?.errorCode));
check("another account or combo target may still answer (no request fault)", result?.requestFault !== true, String(result?.requestFault));
check("nothing was sent upstream", fetched === 0, String(fetched));

process.stdout.write(failed ? `${failed} failed\n` : "all passed\n");
process.exit(failed ? 1 : 0);
