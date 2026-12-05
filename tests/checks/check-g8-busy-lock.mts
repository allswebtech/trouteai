// The busy text of a round-robin combo in the first seconds after an account's usage limit. The
// account answered a usage-limit 429 and the gateway locked it for three weeks; its slots are
// also paused for a few seconds. The text names the lock (until the day it comes back), not the
// short slot pause ("for 1 s more"). In-process, stand-in models. Run from the repository root:
//   sh tests/checks/run.sh check-g8-busy-lock.mts
for (const level of ["log", "info", "debug", "warn", "error"] as const) console[level] = () => {};
const { handleComboChat } = await import("../../open-sse/services/combo.ts");
const slots = await import("../../open-sse/services/combo/adaptiveSlots.ts");
const semaphore = await import("../../open-sse/services/rateLimitSemaphore.ts");
const { clearAllModelLockouts, lockModel } =
  await import("../../open-sse/services/accountFallback.ts");

let failed = 0;
const check = (name: string, ok: boolean, detail = "") => {
  if (!ok) failed++;
  process.stdout.write(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}\n`);
};
const quiet = { info() {}, warn() {}, debug() {}, error() {} };
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

const A = "openai/fake-model-a";
const B = "openai/fake-model-b";
const D = "anthropic/fake-model-d";
const okAnswer = (model: string) =>
  new Response(
    JSON.stringify({
      id: "chatcmpl-fake",
      object: "chat.completion",
      model,
      choices: [{ index: 0, message: { role: "assistant", content: "ok" }, finish_reason: "stop" }],
      usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
    }),
    { status: 200, headers: { "content-type": "application/json" } }
  );

const THREE_WEEKS = 21 * 24 * 3600 * 1000;
let locked = false;
const upstream = async (_body: Record<string, unknown>, modelStr: string) => {
  if (modelStr === D) {
    // What the gateway does for this answer: the account's model is locked until its reset.
    lockModel("anthropic", "conn-d", "fake-model-d", "quota_exhausted", THREE_WEEKS);
    locked = true;
    return new Response(
      JSON.stringify({ error: { message: "usage limit reached", type: "rate_limit_error" } }),
      {
        status: 429,
        headers: {
          "content-type": "application/json",
          "retry-after": String(THREE_WEEKS / 1000),
          "anthropic-ratelimit-unified-status": "rejected",
        },
      }
    );
  }
  await sleep(2500);
  return okAnswer(modelStr);
};

try {
  semaphore.resetAll();
  slots.resetAdaptiveSlots();
  const name = "shop-just-limited";
  const models = [
    { model: A, connectionId: "conn-a" },
    { model: B, connectionId: "conn-b" },
    { model: D, connectionId: "conn-d" },
  ];
  const config = { concurrencyPerModel: 1, queueTimeoutMs: 600, maxRetries: 0 };
  const go = (tag: string) =>
    handleComboChat({
      body: { model: name, messages: [{ role: "user", content: tag }] },
      combo: { name, strategy: "round-robin", models, config },
      handleSingleModel: upstream as never,
      isModelAvailable: async (modelStr: string) => !(locked && modelStr === D),
      log: quiet,
      settings: { promptCacheAffinityEnabled: false, disableSessionStickiness: true },
      allCombos: [],
      signal: null,
    } as never);
  const held: Array<Promise<Response>> = [];
  for (const tag of ["hold-1", "hold-2", "hold-3"]) {
    held.push(go(tag));
    await sleep(30);
  }
  check("the account answered its usage limit and is locked", locked);
  const late = await go("late");
  const text = await late.text();
  await Promise.all(held);
  let message = "";
  try {
    message = JSON.parse(text).error.message;
  } catch {
    message = text.slice(0, 200);
  }
  check("the request right after gets the busy 429", late.status === 429, `${late.status}`);
  check(
    "right after a usage limit: the text names the lock until the day it comes back",
    /1 is on an account at its own limit until \d{4}-\d\d-\d\d \d\d:\d\d UTC and /.test(message),
    message
  );
  check(
    "it does not name the short slot pause as the account's limit",
    !/own limit for \d+ s more/.test(message),
    message
  );
} finally {
  clearAllModelLockouts();
  semaphore.resetAll();
}
process.exit(failed > 0 ? 1 : 0);
