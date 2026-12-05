// The local request queue of an API-key account (open-sse/services/rateLimitManager.ts,
// withRateLimit). Its wait budget (requestQueue.maxWaitMs, 15 s by default) bounds the wait in
// the queue only: a request the upstream answers after 20 s is answered, not dropped while it
// runs. A request that waited in the queue past the budget gets the busy 429 with Retry-After,
// and is never sent later. In-process, a replaced fetch; no network. Run from the repository root:
//   sh tests/checks/run.sh check-g8-queue-wait.mts
for (const level of ["log", "info", "debug", "warn", "error"] as const) console[level] = () => {};
process.removeAllListeners("warning");
process.on("warning", () => {});
const { handleChatCore } = await import("../../open-sse/handlers/chatCore.ts");
const rl = await import("../../open-sse/services/rateLimitManager.ts");
const { DEFAULT_RESILIENCE_SETTINGS } = await import("../../src/lib/resilience/settings.ts");

let failed = 0;
const check = (name: string, ok: boolean, detail = "") => {
  if (!ok) failed++;
  process.stdout.write(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}\n`);
};
const quiet = { info() {}, warn() {}, debug() {}, error() {} };
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

let answerMs = 20_000;
const sent: string[] = [];
const realFetch = globalThis.fetch;
globalThis.fetch = (async (_url: unknown, init?: { body?: string }) => {
  const text = String(init?.body ?? "");
  sent.push(/tag-[a-z0-9]+/.exec(text)?.[0] ?? "?");
  await sleep(answerMs);
  return new Response(
    JSON.stringify({
      id: "chatcmpl-check",
      object: "chat.completion",
      model: "fake-model-q",
      choices: [{ index: 0, message: { role: "assistant", content: "ok" }, finish_reason: "stop" }],
      usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
    }),
    { status: 200, headers: { "content-type": "application/json" } }
  );
}) as never;

const connectionId = `check-queue-${Math.random().toString(36).slice(2, 10)}`;
async function ask(tag: string) {
  const at = Date.now();
  const result: any = await handleChatCore({
    body: {
      model: "openai/fake-model-q",
      stream: false,
      messages: [{ role: "user", content: `hello ${tag}` }],
    },
    modelInfo: { provider: "openai", model: "fake-model-q" },
    credentials: { apiKey: "sk-" + "made-up-value", connectionId, providerSpecificData: {} },
    log: quiet,
  } as never);
  const response: Response | undefined = result?.response;
  const text = response ? await response.clone().text() : "";
  return {
    status: result?.status ?? response?.status,
    ok: result?.success === true,
    retryAfter: response?.headers.get("retry-after") ?? null,
    text,
    ms: Date.now() - at,
  };
}

try {
  await rl.initializeRateLimits();
  // 1. The default budget (15 s), an answer after 20 s: answered.
  await rl.applyRequestQueueSettings({ ...DEFAULT_RESILIENCE_SETTINGS.requestQueue });
  rl.enableRateLimitProtection(connectionId);
  const one = await ask("tag-long");
  check(
    "1. an answer after 20 s on an API-key account with the 15 s queue budget is answered",
    one.ok && one.status === 200 && !/dropped/i.test(one.text),
    `${one.status} after ${one.ms} ms ${one.text.slice(0, 120)}`
  );

  // 2. One at a time, a 2 s budget: the second request waits behind a 5 s answer, gets the busy
  // 429 with Retry-After once its 2 s are over, and is never sent afterwards.
  await rl.applyRequestQueueSettings({
    ...DEFAULT_RESILIENCE_SETTINGS.requestQueue,
    concurrentRequests: 1,
    maxWaitMs: 2_000,
  });
  rl.enableRateLimitProtection(connectionId);
  answerMs = 5_000;
  sent.length = 0;
  const first = ask("tag-first");
  await sleep(200);
  const second = await ask("tag-second");
  const firstDone = await first;
  check(
    "2. the running request is answered",
    firstDone.ok && firstDone.status === 200,
    `${firstDone.status} after ${firstDone.ms} ms`
  );
  check(
    "2. the request that waited past the budget gets a 429 with Retry-After",
    second.status === 429 && Number(second.retryAfter) >= 1 && Number(second.retryAfter) <= 55,
    `${second.status}, Retry-After ${second.retryAfter}, after ${second.ms} ms`
  );
  check(
    "2. it says the gateway is busy, as a rate_limit_error",
    /gateway is busy/i.test(second.text) && /rate_limit_error/.test(second.text),
    second.text.slice(0, 200)
  );
  check(
    "2. its answer comes after the budget, not after the running request",
    second.ms >= 1_800 && second.ms < 4_500,
    `${second.ms} ms`
  );
  await sleep(1_000);
  check(
    "2. the request that waited too long is never sent later",
    !sent.includes("tag-second"),
    sent.join(",")
  );
} finally {
  globalThis.fetch = realFetch;
  await rl.__resetRateLimitManagerForTests();
}
process.exit(failed > 0 ? 1 : 0);
