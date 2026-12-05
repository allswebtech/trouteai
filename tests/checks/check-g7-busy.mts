// A busy round-robin combo: the number of requests an account is sent at once adapts to what
// the upstream takes (grows while requests wait, shrinks on a rate limit, stays inside its
// bounds); a stand-in upstream that takes 6 at once and refuses the 7th makes the gateway
// settle at 6 and refuse nobody 6 slots can serve.
// In-process, round-robin combos with stand-in models.
//
//   DATA_DIR=$(mktemp -d) npx tsx --tsconfig tsconfig.json tests/checks/check-g7-busy.mts
import { handleComboChat } from "../../open-sse/services/combo.ts";
import * as slots from "../../open-sse/services/combo/adaptiveSlots.ts";
import {
  busyResponse,
  estimateRetryAfterSeconds,
  recordSlotHold,
  waitingCount,
} from "../../open-sse/services/combo/fairQueue.ts";
import * as semaphore from "../../open-sse/services/rateLimitSemaphore.ts";
import { clearAllModelLockouts, lockModel } from "../../open-sse/services/accountFallback.ts";

let failed = 0;
const check = (name: string, ok: boolean, detail = "") => {
  if (!ok) failed++;
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`);
};

const quiet = { info() {}, warn() {}, debug() {}, error() {} };
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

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

const rateLimited = () =>
  new Response(
    JSON.stringify({ error: { message: "Too many requests at once", type: "rate_limit_error" } }),
    { status: 429, headers: { "content-type": "application/json", "retry-after": "1" } }
  );

const A = "openai/fake-model-a";

// ── 1. Growth, shrink and bounds of one account's count ─────────────────────────────────────
{
  slots.resetAdaptiveSlots();
  slots.__setSlotSpellsForTests({ growAfterMs: 100, retryAfterMs: 400 });
  const key = "combo:unit:a";
  check("starts at the floor", slots.slotLimit(key, 3, 10) === 3);
  check(
    "no growth before a spell without a rate limit",
    slots.growWhileWaiting(key, 3, false) === false && slots.slotsNow(key, 0) === 3
  );
  await sleep(120);
  check("no growth while a slot is still free", slots.growWhileWaiting(key, 2, false) === false);
  check("no growth while the account is paused", slots.growWhileWaiting(key, 3, true) === false);
  check(
    "one more after a spell while every slot is in use and requests wait",
    slots.growWhileWaiting(key, 3, false) === true && slots.slotsNow(key, 0) === 4
  );
  check(
    "only one per spell",
    slots.growWhileWaiting(key, 4, false) === false && slots.slotsNow(key, 0) === 4
  );
  for (let i = 0; i < 10; i++) {
    await sleep(110);
    slots.growWhileWaiting(key, slots.slotsNow(key, 0), false);
  }
  check("never above the ceiling", slots.slotsNow(key, 0) === 10, `${slots.slotsNow(key, 0)}`);
  slots.shrinkAfterRateLimit(key);
  check("a rate limit takes one back", slots.slotsNow(key, 0) === 9);
  await sleep(120);
  check(
    "the refused number is not tried again inside the long spell",
    slots.growWhileWaiting(key, 9, false) === false && slots.slotsNow(key, 0) === 9
  );
  await sleep(320);
  check(
    "the refused number is tried again after the long spell",
    slots.growWhileWaiting(key, 9, false) === true && slots.slotsNow(key, 0) === 10
  );
  for (let i = 0; i < 12; i++) slots.shrinkAfterRateLimit(key);
  check("never under the floor", slots.slotsNow(key, 0) === 3, `${slots.slotsNow(key, 0)}`);
  const lifted = slots.slotLimit(key, 5, 10);
  for (let i = 0; i < 3; i++) {
    await sleep(110);
    slots.growWhileWaiting(key, slots.slotsNow(key, 0), false);
  }
  const grown = slots.slotsNow(key, 0);
  const capped = slots.slotLimit(key, 5, 6);
  const lowered = slots.slotLimit(key, 1, 6);
  check(
    "a raised floor lifts the count, a lowered ceiling caps it, a lowered floor starts it again",
    lifted === 5 && grown === 8 && capped === 6 && lowered === 1,
    `${lifted}, ${grown}, ${capped}, ${lowered}`
  );
  const fixed = "combo:unit:fixed";
  check(
    "a ceiling at the floor keeps the floor and never grows",
    slots.slotLimit(fixed, 4, 4) === 4 &&
      slots.growWhileWaiting(fixed, 4, false) === false &&
      slots.slotsNow(fixed, 4) === 4
  );
  check("a ceiling under the floor keeps the floor", slots.slotLimit("combo:unit:low", 6, 2) === 6);
  slots.resetAdaptiveSlots();
}

// ── 2. A stand-in upstream that takes 6 at once and refuses the 7th ─────────────────────────
// Requests arrive at 16 a second, each held 300 ms upstream: 3 at once serve 10 a second, so a
// fixed 3 refuses many past the 2.5 s wait budget; 6 at once serve 20 a second.
{
  semaphore.resetAll();
  slots.resetAdaptiveSlots();
  slots.__setSlotSpellsForTests({ growAfterMs: 150, retryAfterMs: 60_000 });
  const TAKES = 6;
  let inFlight = 0;
  let mostAtOnce = 0;
  let upstreamRefused = 0;
  let upstreamAnswered = 0;
  const upstream = async (_body: Record<string, unknown>, modelStr: string) => {
    if (inFlight >= TAKES) {
      upstreamRefused++;
      return rateLimited();
    }
    inFlight++;
    mostAtOnce = Math.max(mostAtOnce, inFlight);
    await sleep(300);
    inFlight--;
    upstreamAnswered++;
    return okAnswer(modelStr);
  };
  const config = { concurrencyPerModel: 3, concurrencyCeilingPerModel: 10, queueTimeoutMs: 2500, maxRetries: 0 };
  const go = (n: number, cfg: Record<string, unknown> = config) =>
    handleComboChat({
      body: { model: "shop-takes6", messages: [{ role: "user", content: `t${n}` }] },
      combo: { name: "shop-takes6", strategy: "round-robin", models: [A], config: cfg },
      handleSingleModel: upstream as never,
      isModelAvailable: async () => true,
      log: quiet,
      settings: { promptCacheAffinityEnabled: false, disableSessionStickiness: true },
      allCombos: [],
      signal: null,
    } as never);
  const answers: Array<Promise<Response>> = [];
  const RUN_MS = 6000;
  const started = Date.now();
  let n = 0;
  let key = "";
  while (Date.now() - started < RUN_MS) {
    answers.push(go(n++));
    await sleep(1000 / 16);
    key ||= Object.keys(semaphore.getStats()).find((k) => k.startsWith("combo:shop-takes6:")) ?? "";
  }
  const results = await Promise.all(answers);
  const statuses: Record<string, number> = {};
  for (const r of results) statuses[r.status] = (statuses[r.status] || 0) + 1;
  check(
    "16 a second, 300 ms each: nobody that 6 at once can serve is refused",
    results.length > 50 && results.every((r) => r.status === 200),
    `${results.length} requests: ${JSON.stringify(statuses)}, count ${slots.slotsNow(key, 0)}`
  );

  // Then nine clients that ask again the moment they have an answer: more than 6 at once is
  // always wanted, so the count reaches 7, the upstream refuses, and it steps back to 6.
  const patient = { ...config, queueTimeoutMs: 10_000 };
  const loopStatuses: Record<string, number> = {};
  let loopCount = 0;
  const loopUntil = Date.now() + 4000;
  await Promise.all(
    Array.from({ length: 9 }, async (_, c) => {
      while (Date.now() < loopUntil) {
        const r = await go(1000 + c * 1000 + loopCount++, patient);
        loopStatuses[r.status] = (loopStatuses[r.status] || 0) + 1;
      }
    })
  );
  const learned = slots.slotsNow(key, 0);
  check(
    "the account settles at the 6 the upstream takes",
    learned === 6 && mostAtOnce === 6 && upstreamRefused >= 1,
    `count ${learned}, most at once upstream ${mostAtOnce}, refused at 7: ${upstreamRefused}`
  );
  check(
    "the upstream refused only the probes above 6, and every client got its answer",
    upstreamRefused >= 1 &&
      upstreamRefused <= 3 &&
      Object.keys(loopStatuses).join(",") === "200" &&
      upstreamAnswered === results.length + loopCount,
    `refused ${upstreamRefused}, answered ${upstreamAnswered}, clients ${JSON.stringify(loopStatuses)}`
  );
  slots.resetAdaptiveSlots();
}

// ── 3. Fair between clients: one slot, a request holding it, then a crowd of one client and a
// single request of another. The single one is served second, not after the crowd.
async function servedOrder(
  name: string,
  crowd: { key?: string; conversation?: string; text: (i: number) => string },
  single: { key?: string; conversation?: string; text: string }
): Promise<{ position: number; order: string[]; statuses: number[] }> {
  semaphore.resetAll();
  slots.resetAdaptiveSlots();
  const order: string[] = [];
  const upstream = async (body: Record<string, unknown>, modelStr: string) => {
    const messages = body.messages as Array<{ content: string }>;
    order.push(messages[messages.length - 1].content);
    // The first request holds the one slot until all 31 others wait, even on a busy machine.
    if (order.length === 1) {
      const until = Date.now() + 15_000;
      while (waitingCount(name) < 31 && Date.now() < until) await sleep(10);
    }
    await sleep(15);
    return okAnswer(modelStr);
  };
  const config = { concurrencyPerModel: 1, queueTimeoutMs: 20_000, maxRetries: 0 };
  const go = (tag: string, first: string, who: { key?: string; conversation?: string }) =>
    handleComboChat({
      body: {
        model: name,
        messages: [
          { role: "user", content: first },
          { role: "assistant", content: "earlier answer" },
          { role: "user", content: tag },
        ],
      },
      combo: { name, strategy: "round-robin", models: [A], config },
      handleSingleModel: upstream as never,
      isModelAvailable: async () => true,
      log: quiet,
      settings: { promptCacheAffinityEnabled: false, disableSessionStickiness: true },
      allCombos: [],
      signal: null,
      clientKey: who.key ?? null,
      conversationKey: who.conversation ?? null,
    } as never);
  const all = [go("hold", "hold", {})];
  await sleep(20);
  for (let i = 0; i < 30; i++) {
    all.push(go(`crowd-${i}`, crowd.text(i), crowd));
    await sleep(1);
  }
  all.push(go("single", single.text, single));
  const answers = await Promise.all(all);
  const waiters = order.slice(1);
  return {
    position: waiters.indexOf("single") + 1,
    order: waiters,
    statuses: [...new Set(answers.map((r) => r.status))],
  };
}
{
  const r = await servedOrder(
    "shop-fair-keys",
    { key: "key-a", text: (i) => `task ${i}` },
    { key: "key-b", text: "task b" }
  );
  check(
    "30 waiters of API key A, then 1 of key B: B is served second",
    r.position === 2 && r.order.length === 31 && r.statuses.join() === "200",
    `B served as ${r.position} of ${r.order.length}, first ${r.order.slice(0, 3).join(",")}`
  );
}
{
  const r = await servedOrder(
    "shop-fair-sessions",
    { key: "key-a", conversation: "session-x", text: () => "task x" },
    { key: "key-a", conversation: "session-y", text: "task y" }
  );
  check(
    "30 waiters of one conversation, then 1 of another conversation of the same key: served second",
    r.position === 2 && r.order.length === 31 && r.statuses.join() === "200",
    `served as ${r.position} of ${r.order.length}`
  );
}
{
  const r = await servedOrder(
    "shop-fair-first-message",
    { text: () => "the same first message" },
    { text: "another first message" }
  );
  check(
    "no key, no session: 30 waiters of one first message, then 1 of another: served second",
    r.position === 2 && r.order.length === 31 && r.statuses.join() === "200",
    `served as ${r.position} of ${r.order.length}`
  );
}
{
  const r = await servedOrder(
    "shop-fair-crowd-order",
    { key: "key-a", text: (i) => `task ${i}` },
    { key: "key-a", text: "task 30" }
  );
  check(
    "one key, all different conversations: first come, first served as before",
    r.order.join(",") ===
      [...Array.from({ length: 30 }, (_, i) => `crowd-${i}`), "single"].join(","),
    r.order.slice(0, 4).join(",")
  );
}

// ── 4. The busy answer keeps a coding tool asking again: Claude Code retries a 429 up to ten
// times when its Retry-After is 60 s or less and ends the turn at once above that (measured
// with Claude Code 2.1.337). A long queue must not name more; no usage-limit headers.
{
  for (let i = 0; i < 20; i++) recordSlotHold("shop-long", 30_000);
  const longQueue = estimateRetryAfterSeconds("shop-long", 51, 9);
  const shortQueue = estimateRetryAfterSeconds("shop-long", 1, 9);
  check(
    "a long queue (51 waiting, 9 slots, 30 s a request) names a Retry-After of 60 s or less",
    longQueue >= 1 && longQueue <= 60,
    `${longQueue} s`
  );
  check("a short queue keeps its own estimate", shortQueue === 4, `${shortQueue} s`);
  const answer = busyResponse("shop-long", 9, 51, longQueue, 45_000);
  const headerNames = [...answer.headers.keys()];
  const body = await answer.text();
  check(
    "the busy answer is a 429 rate_limit_error with only Retry-After, no usage-limit headers",
    answer.status === 429 &&
      Number(answer.headers.get("retry-after")) === longQueue &&
      !headerNames.some((h) => /ratelimit|should-retry/i.test(h)) &&
      /"type":"rate_limit_error"/.test(body) &&
      !/usage limit/i.test(body) &&
      body.includes(`try again in ${longQueue} seconds`),
    `${answer.status} ${headerNames.join(",")}`
  );
}

// ── 5. The busy text is true: every account of the combo is counted, and slots that cannot
// be used say why. One slot per account, a 600 ms wait budget.
const B = "openai/fake-model-b";
const C = "openai/fake-model-c";
function limitedUpstream(cLate: () => Response) {
  return async (body: Record<string, unknown>, modelStr: string) => {
    const tag = (body.messages as Array<{ content: string }>)[0].content;
    if (modelStr === C) {
      // C takes none of the holding requests (an error), and answers the late one as set.
      if (tag.startsWith("hold")) {
        return new Response(JSON.stringify({ error: { message: "boom" } }), {
          status: 500,
          headers: { "content-type": "application/json" },
        });
      }
      return cLate();
    }
    if (modelStr === B && tag === "pause-me") {
      return new Response(
        JSON.stringify({ error: { message: "slow down", type: "rate_limit_error" } }),
        {
          status: 429,
          headers: { "content-type": "application/json", "retry-after": "4" },
        }
      );
    }
    await sleep(2500);
    return okAnswer(modelStr);
  };
}
async function busyText(
  name: string,
  models: string[],
  upstream: ReturnType<typeof limitedUpstream>,
  tags: string[],
  usable: (modelStr: string) => boolean = () => true
): Promise<string> {
  semaphore.resetAll();
  slots.resetAdaptiveSlots();
  const config = { concurrencyPerModel: 1, queueTimeoutMs: 600, maxRetries: 0 };
  const go = (tag: string) =>
    handleComboChat({
      body: { model: name, messages: [{ role: "user", content: tag }] },
      combo: { name, strategy: "round-robin", models, config },
      handleSingleModel: upstream as never,
      isModelAvailable: async (modelStr: string) => usable(modelStr),
      log: quiet,
      settings: { promptCacheAffinityEnabled: false, disableSessionStickiness: true },
      allCombos: [],
      signal: null,
    } as never);
  const held: Array<Promise<Response>> = [];
  for (const tag of tags) {
    held.push(go(tag));
    await sleep(30);
  }
  const late = await go("late");
  const text = await late.text();
  await Promise.all(held);
  let message = "";
  try {
    message = JSON.parse(text).error.message;
  } catch {
    message = text.slice(0, 200);
  }
  return `${late.status} ${message}`;
}
const late429 = (seconds: number) => () =>
  new Response(JSON.stringify({ error: { message: "slow down", type: "rate_limit_error" } }), {
    status: 429,
    headers: { "content-type": "application/json", "retry-after": String(seconds) },
  });
{
  const text = await busyText("shop-all", [A, B], limitedUpstream(late429(30)), [
    "hold-1",
    "hold-2",
  ]);
  check(
    "every slot in use: all of them counted",
    text.startsWith("429 The gateway is busy: all 2 slots of combo 'shop-all' are in use and "),
    text
  );
}
{
  const text = await busyText("shop-paused", [A, B], limitedUpstream(late429(30)), [
    "hold-1",
    "pause-me",
  ]);
  check(
    "a paused account: its slot is counted and said to be paused, for how long",
    /^429 The gateway is busy: 1 of the 2 slots of combo 'shop-paused' is in use, 1 is paused after a rate limit for [1-5] s more and /.test(
      text
    ),
    text
  );
}
{
  const text = await busyText("shop-own-limit", [A, B, C], limitedUpstream(late429(30)), [
    "hold-1",
    "hold-2",
  ]);
  check(
    "an account at its own limit: counted, and said until when",
    /^429 The gateway is busy: 2 of the 3 slots of combo 'shop-own-limit' are in use, 1 is on an account at its own limit for (29|30) s more and /.test(
      text
    ),
    text
  );
}
{
  const text = await busyText("shop-far-limit", [A, B, C], limitedUpstream(late429(7200)), [
    "hold-1",
    "hold-2",
  ]);
  check(
    "an account at its own limit for long: the time of day it comes back",
    /2 of the 3 slots of combo 'shop-far-limit' are in use, 1 is on an account at its own limit until \d\d:\d\d UTC and /.test(
      text
    ),
    text
  );
}
{
  // C has no usable credentials now (switched off, used up): the availability check says no,
  // with no known end.
  const text = await busyText(
    "shop-out",
    [A, B, C],
    limitedUpstream(late429(30)),
    ["hold-1", "hold-2"],
    (modelStr) => modelStr !== C
  );
  check(
    "an account that cannot take the request now: counted, and said so",
    /^429 The gateway is busy: 2 of the 3 slots of combo 'shop-out' are in use, 1 is on an account that cannot take this request now and /.test(
      text
    ),
    text
  );
}

{
  // C is of another provider and its quota is used up: a usage-limit 429 with a reset three
  // weeks away. The text names the day it comes back, not "cannot take this request now".
  const D = "anthropic/fake-model-d";
  const usedUp = async (body: Record<string, unknown>, modelStr: string) => {
    if (modelStr === D) {
      return new Response(
        JSON.stringify({ error: { message: "usage limit reached", type: "rate_limit_error" } }),
        {
          status: 429,
          headers: {
            "content-type": "application/json",
            "retry-after": String(21 * 24 * 3600),
            "anthropic-ratelimit-unified-status": "rejected",
          },
        }
      );
    }
    return limitedUpstream(late429(30))(body, modelStr);
  };
  const text = await busyText("shop-used-up", [A, B, D], usedUp as never, ["hold-1", "hold-2"]);
  check(
    "an account with its quota used up: at its own limit until the day and time of its reset",
    /^429 The gateway is busy: 2 of the 3 slots of combo 'shop-used-up' are in use, 1 is on an account at its own limit until \d{4}-\d\d-\d\d \d\d:\d\d UTC and /.test(
      text
    ),
    text
  );
}

{
  // C is skipped before any call: its model is locked with its quota used up for three weeks
  // (what the gateway holds for an account like that). The text names the day it comes back.
  lockModel("openai", "conn-c", "fake-model-c", "quota_exhausted", 21 * 24 * 3600 * 1000);
  const models = [
    { model: A, connectionId: "conn-a" },
    { model: B, connectionId: "conn-b" },
    { model: C, connectionId: "conn-c" },
  ];
  const text = await busyText(
    "shop-locked",
    models as never,
    limitedUpstream(late429(30)),
    ["hold-1", "hold-2"],
    (modelStr) => modelStr !== C
  );
  clearAllModelLockouts();
  check(
    "an account skipped for a used-up quota lock: at its own limit until the day of its reset",
    /^429 The gateway is busy: 2 of the 3 slots of combo 'shop-locked' are in use, 1 is on an account at its own limit until \d{4}-\d\d-\d\d \d\d:\d\d UTC and /.test(
      text
    ),
    text
  );
}

{
  // The same on a custom node: the step names the model by the node prefix ("lm/..."), the
  // gateway keeps the lock under the node id, the provider of the account.
  const { createProviderConnection } = await import("../../src/lib/db/providers.ts");
  const nodeId = "anthropic-compatible-made-up-node";
  const account = (await createProviderConnection({
    provider: nodeId,
    authType: "apikey",
    name: "node-account",
    apiKey: "made-up-" + "value",
  })) as { id: string };
  const E = "lm/fake-model-e";
  lockModel(nodeId, account.id, "fake-model-e", "quota_exhausted", 21 * 24 * 3600 * 1000);
  const models = [
    { model: A, connectionId: "conn-a" },
    { model: B, connectionId: "conn-b" },
    { model: E, connectionId: account.id },
  ];
  const text = await busyText(
    "shop-node-locked",
    models as never,
    limitedUpstream(late429(30)),
    ["hold-1", "hold-2"],
    (modelStr) => modelStr !== E
  );
  clearAllModelLockouts();
  check(
    "an account of a custom node skipped for a used-up quota lock: until the day of its reset",
    /^429 The gateway is busy: 2 of the 3 slots of combo 'shop-node-locked' are in use, 1 is on an account at its own limit until \d{4}-\d\d-\d\d \d\d:\d\d UTC and /.test(
      text
    ),
    text
  );
}

if (failed > 0) process.exitCode = 1;
