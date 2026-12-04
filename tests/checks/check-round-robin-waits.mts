// A round-robin combo of two pinned accounts as many coding sessions use it: a conversation
// keeps the account that holds its prompt cache through a full account and a short rate limit,
// a request waits when every account cools down for a short while, a turn without a pin starts
// on the less busy account, and every wait ends inside one budget before a streamed client's
// keep-alive opens. In-process, stand-in accounts whose rate limit resets after one second.
//
//   DATA_DIR=$(mktemp -d) npx tsx --tsconfig tsconfig.json tests/checks/check-round-robin-waits.mts
import { handleComboChat } from "../../open-sse/services/combo.ts";
import * as semaphore from "../../open-sse/services/rateLimitSemaphore.ts";
import { resetPacing } from "../../open-sse/services/combo/roundRobinWaits.ts";
import * as sticky from "../../open-sse/services/combo/sessionStickiness.ts";
import { waitingCount } from "../../open-sse/services/combo/fairQueue.ts";
import { getDefaultComboConfig } from "../../open-sse/services/comboConfig.ts";
import { resolveStreamFlagKeepaliveThreshold } from "../../open-sse/utils/keepaliveThreshold.ts";
import { clearAllModelLockouts, lockModel } from "../../open-sse/services/accountFallback.ts";

let failed = 0;
const check = (name: string, ok: boolean, detail = "") => {
  if (!ok) failed++;
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`);
};
const logLines: string[] = [];
const note =
  (level: string) =>
  (tag: string, msg: unknown) =>
    logLines.push(`${level} ${tag} ${String(msg)}`);
const log = { info: note("info"), warn: note("warn"), debug() {}, error: note("error") };
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
sticky.__setStickinessHeadroomFetcherForTests(async () => undefined);
sticky.__setStickinessConnectionFetcherForTests(async () => ({}));
sticky.__setStickinessQuotaCheckerForTests(() => false);

const MODEL = "kiro/claude-opus-5.5";
const RAW = "claude-opus-5.5";
const ACCOUNTS = ["alpha", "bravo"];
type Msg = { role: string; content: string };

// The stand-in upstream, one per account. A refusal locks the model on that account in memory,
// as the gateway's single-model layer does after an upstream 429.
const up = {
  holdMs: { alpha: 100, bravo: 100 } as Record<string, number>,
  lockedUntil: { alpha: 0, bravo: 0 } as Record<string, number>,
  starts: { alpha: [] as number[], bravo: [] as number[] } as Record<string, number[]>,
  limit: 0, // starts allowed per window per account; 0 = no limit
  windowMs: 2000,
  cooldownMs: 1000,
  // A forced 429's reset: longer than the combo's retry delay (2 s), as the real 5 s is, so a
  // plain retry of the same account cannot take it.
  forcedResetMs: 2500,
  force: new Map<string, number>(),
  // "<account>|<tag>" -> an answer of its own, once
  custom: new Map<string, () => Response>(), // "<account>|<tag>" -> status to answer once
  calls: [] as Array<{ tag: string; account: string; at: number; status: number }>,
  refused: 0,
};
function lock(account: string, ms: number) {
  up.lockedUntil[account] = Date.now() + ms;
  lockModel("kiro", account, RAW, "rate_limit", ms);
}
function refusal(account: string, ms = up.cooldownMs) {
  lock(account, ms);
  up.refused++;
  const sec = Math.ceil(ms / 1000);
  return new Response(
    JSON.stringify({
      error: {
        message: `[${MODEL}] [429]: Too many requests, please wait before trying again. (reset after ${sec}s)`,
        type: "rate_limit_error",
      },
    }),
    {
      status: 429,
      headers: {
        "content-type": "application/json",
        "retry-after": String(sec),
        "x-trouteai-selected-connection-id": account,
      },
    }
  );
}
async function handleSingleModel(
  body: Record<string, unknown>,
  _modelStr: string,
  target: { connectionId?: string }
) {
  const account = String(target?.connectionId);
  const messages = body.messages as Msg[];
  const tag = [...messages].reverse().find((m) => m.role === "user")?.content ?? "";
  const now = Date.now();
  const custom = up.custom.get(`${account}|${tag}`);
  if (custom) {
    up.custom.delete(`${account}|${tag}`);
    const answer = custom();
    up.calls.push({ tag, account, at: now, status: answer.status });
    if (answer.status === 429) up.refused++;
    return answer;
  }
  const forced = up.force.get(`${account}|${tag}`);
  if (forced !== undefined) {
    up.force.delete(`${account}|${tag}`);
    up.calls.push({ tag, account, at: now, status: forced });
    if (forced === 429) return refusal(account, up.forcedResetMs);
    if (forced === 4290) {
      up.calls.at(-1)!.status = 429;
      return refusal(account, 60_000);
    }
    return new Response(JSON.stringify({ error: { message: "The key was refused" } }), {
      status: forced,
      headers: { "content-type": "application/json", "x-trouteai-selected-connection-id": account },
    });
  }
  if (up.limit > 0) {
    const recent = (up.starts[account] = up.starts[account].filter((t) => now - t < up.windowMs));
    if (recent.length >= up.limit) {
      up.calls.push({ tag, account, at: now, status: 429 });
      return refusal(account);
    }
    recent.push(now);
  }
  up.calls.push({ tag, account, at: now, status: 200 });
  await sleep(up.holdMs[account]);
  return new Response(
    JSON.stringify({
      id: "msg_fake",
      type: "message",
      role: "assistant",
      model: MODEL,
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
// What the gateway's own availability check answers for a pinned step whose model is locked.
const isModelAvailable = async (_m: string, target: { connectionId?: string }) =>
  Date.now() >= (up.lockedUntil[String(target?.connectionId)] || 0);

function send(
  comboName: string,
  messages: Msg[],
  config: Record<string, unknown> = {},
  signal: AbortSignal | null = null
) {
  return handleComboChat({
    body: { model: comboName, messages, stream: false },
    combo: {
      name: comboName,
      strategy: "round-robin",
      models: ACCOUNTS.map((id, i) => ({
        id: `${comboName}-${i}`,
        kind: "model",
        model: MODEL,
        providerId: "kiro",
        connectionId: id,
        weight: 0,
      })),
      config,
    },
    handleSingleModel: handleSingleModel as never,
    isModelAvailable: isModelAvailable as never,
    log,
    settings: {},
    allCombos: [],
    signal,
  } as never) as Promise<Response>;
}
const conv = (name: string, turns: number): Msg[] => {
  const out: Msg[] = [{ role: "user", content: `${name}: turn 1` }];
  for (let t = 2; t <= turns; t++)
    out.push({ role: "assistant", content: "ok" }, { role: "user", content: `${name}: turn ${t}` });
  return out;
};
const servedBy = (tag: string) =>
  up.calls.filter((c) => c.tag === tag && c.status === 200).at(-1)?.account;
const slotsInUse = () =>
  Object.entries(semaphore.getStats()).reduce((n, [, s]) => n + (s.running || 0), 0);
const reset = () => {
  up.calls.length = 0;
  up.force.clear();
  up.custom.clear();
  up.limit = 0;
  up.lockedUntil.alpha = up.lockedUntil.bravo = 0;
  up.starts.alpha = [];
  up.starts.bravo = [];
  up.holdMs.alpha = up.holdMs.bravo = 100;
  up.refused = 0;
  semaphore.resetAll();
  sticky.clearAllStickyBindings();
  clearAllModelLockouts();
  resetPacing();
  logLines.length = 0;
};
const other = (a: string) => ACCOUNTS.find((x) => x !== a)!;

// 1. The default wait budget ends before the keep-alive stream of a streamed request opens.
{
  const d = getDefaultComboConfig() as Record<string, unknown>;
  const keepAlive = resolveStreamFlagKeepaliveThreshold(MODEL) ?? Infinity;
  check(
    "the default wait budget ends before the keep-alive stream opens (a refusal is a real 429)",
    Number(d.queueTimeoutMs) < keepAlive && Number(d.queueTimeoutMs) === 45000,
    `${d.queueTimeoutMs} ms against ${keepAlive} ms`
  );
}

// 2. New conversations spread; their later turns stay.
{
  reset();
  const first: Record<string, number> = {};
  for (let n = 1; n <= 10; n++) {
    await send("rr1", conv(`c${n}`, 1));
    const a = servedBy(`c${n}: turn 1`)!;
    first[a] = (first[a] || 0) + 1;
  }
  check(
    "ten new conversations, one after another, start 5 and 5",
    first.alpha === 5 && first.bravo === 5,
    JSON.stringify(first)
  );
  let moved = 0;
  for (let n = 1; n <= 10; n++) {
    await send("rr1", conv(`c${n}`, 2));
    if (servedBy(`c${n}: turn 2`) !== servedBy(`c${n}: turn 1`)) moved++;
  }
  check("every second turn is answered by the account of its conversation", moved === 0, `${moved} moved`);
}

// 3. Its account answers 429 with a near reset: the turn waits there, the wait is logged.
{
  reset();
  await send("rr2", conv("p", 1));
  const home = servedBy("p: turn 1")!;
  up.force.set(`${home}|p: turn 2`, 429);
  const t = Date.now();
  const r2 = await send("rr2", conv("p", 2));
  const took = Date.now() - t;
  const by2 = servedBy("p: turn 2");
  check(
    "a turn whose account answers 429 with a near reset waits and is answered by its own account",
    r2.status === 200 && by2 === home && took >= up.forcedResetMs,
    `${r2.status} by ${by2 === home ? "own" : "other"} after ${took} ms`
  );
  const start = logLines.find((l) => /Waiting \d+s for account alpha|Waiting \d+s for account bravo/.test(l));
  const end = logLines.find((l) => /Waited \d+s for account (alpha|bravo); asking it again/.test(l));
  check("the wait for its own account is logged at its start and its end, with the cause", !!start && /rate limited/.test(start) && !!end, `${start} | ${end}`);
  await send("rr2", conv("p", 3));
  check("the next turn is on its own account too", servedBy("p: turn 3") === home, `${servedBy("p: turn 3")}`);
}

// 3b. Arriving while its account's lock runs: the turn waits it out there.
{
  reset();
  await send("rr2b", conv("l", 1));
  const home = servedBy("l: turn 1")!;
  lock(home, 1000);
  const t = Date.now();
  const r = await send("rr2b", conv("l", 2));
  const took = Date.now() - t;
  check(
    "a turn that arrives while its account's short lock runs waits it out and stays",
    r.status === 200 && servedBy("l: turn 2") === home && took >= 900,
    `${r.status} by ${servedBy("l: turn 2") === home ? "own" : "other"} after ${took} ms`
  );
}

// 3c. A reset past the bound (60 s): the turn moves at once, and its pin with it.
{
  reset();
  await send("rr2c", conv("m", 1));
  const home = servedBy("m: turn 1")!;
  up.force.set(`${home}|m: turn 2`, 4290);
  const t = Date.now();
  const r = await send("rr2c", conv("m", 2));
  const took = Date.now() - t;
  check(
    "a reset of 60 s moves the turn to the other account at once",
    r.status === 200 && servedBy("m: turn 2") === other(home) && took < 1000,
    `${r.status} by ${servedBy("m: turn 2")} after ${took} ms`
  );
  up.lockedUntil[home] = 0;
  clearAllModelLockouts();
  await send("rr2c", conv("m", 3));
  check("its next turn stays on the account that answered it", servedBy("m: turn 3") === other(home), `${servedBy("m: turn 3")}`);
}

// 3d. A refused key (401) ends the account for long: the pin goes and the turn moves.
{
  reset();
  await send("rr2d", conv("k", 1));
  const home = servedBy("k: turn 1")!;
  up.force.set(`${home}|k: turn 2`, 401);
  const r = await send("rr2d", conv("k", 2));
  check("a 401 moves the turn at once", r.status === 200 && servedBy("k: turn 2") === other(home), `${servedBy("k: turn 2")}`);
  await send("rr2d", conv("k", 3));
  check("after a 401 the conversation stays on its new account", servedBy("k: turn 3") === other(home), `${servedBy("k: turn 3")}`);
}

// 4. Its account is full: the turn waits for a slot there (past the old quarter-of-budget cap).
{
  reset();
  const cfg = { queueTimeoutMs: 8000 };
  await send("rr3", conv("q", 1), cfg);
  const home = servedBy("q: turn 1")!;
  const fillers: string[] = [];
  for (let n = 1; fillers.length < 3 && n < 20; n++) {
    await send("rr3", conv(`f${n}`, 1), cfg);
    if (servedBy(`f${n}: turn 1`) === home) fillers.push(`f${n}`);
  }
  up.holdMs[home] = 3500;
  const running = fillers.map((f) => send("rr3", conv(f, 2), cfg));
  await sleep(100);
  const t = Date.now();
  const r = await send("rr3", conv("q", 2), cfg);
  const took = Date.now() - t;
  up.holdMs[home] = 100;
  await Promise.all(running);
  check(
    "a turn whose account is full waits for a slot there (no cold send elsewhere)",
    r.status === 200 && servedBy("q: turn 2") === home && took >= 3000,
    `by ${servedBy("q: turn 2") === home ? "own" : "other"} after ${took} ms`
  );
  check(
    "the wait for a slot is logged at its start and its end",
    logLines.some((l) => /Waiting up to \d+s for a slot of account/.test(l)) &&
      logLines.some((l) => /Waited \d+s for a slot of account .*: got one/.test(l))
  );
}

// 5. Every account cooling down for a short while: the request waits and is answered.
{
  reset();
  await send("rr4", conv("z", 1));
  lock("alpha", 1000);
  lock("bravo", 1000);
  const r = await send("rr4", conv("z", 2));
  check("both accounts cooling: a pinned turn waits and is answered", r.status === 200, `status ${r.status}`);
  reset();
  lock("alpha", 1000);
  lock("bravo", 1200);
  const t = Date.now();
  const r2 = await send("rr4n", conv("zn", 1));
  check(
    "both accounts cooling: a new conversation waits for the first one and is answered",
    r2.status === 200 && Date.now() - t >= 900,
    `status ${r2.status} after ${Date.now() - t} ms`
  );
  check(
    "the wait for every account is logged at its start and its end",
    logLines.some((l) => /is cooling down: waiting \d+s/.test(l)) &&
      logLines.some((l) => /Waited \d+s for the accounts of rr4n/.test(l))
  );
  reset();
  await send("rr4b", conv("y", 1));
  up.force.set("alpha|y: turn 2", 429);
  up.force.set("bravo|y: turn 2", 429);
  const r3 = await send("rr4b", conv("y", 2));
  check("both accounts answer 429 with a near reset: the pinned turn waits and is answered", r3.status === 200, `status ${r3.status}`);
  reset();
  up.force.set("alpha|yn: turn 1", 429);
  up.force.set("bravo|yn: turn 1", 429);
  const r4 = await send("rr4c", conv("yn", 1));
  check("both accounts answer 429 to a new conversation: it waits and is answered", r4.status === 200, `status ${r4.status}`);
  // Past the budget: a real 429 with a true Retry-After, at once.
  reset();
  lock("alpha", 60_000);
  lock("bravo", 60_000);
  const t5 = Date.now();
  const r5 = await send("rr4d", conv("w", 1));
  const ra5 = Number(r5.headers.get("retry-after"));
  check(
    "every account only skipped for a lock past the budget (nothing sent): a 429 at once with its true Retry-After",
    r5.status === 429 && Date.now() - t5 < 1000 && ra5 >= 55 && ra5 <= 60,
    `status ${r5.status} after ${Date.now() - t5} ms, retry-after ${r5.headers.get("retry-after")}`
  );
  // A request that only ever met the learned pace and short locks (never sent anything itself)
  // until its budget ended: a 429 with a Retry-After, never the 503 for accounts switched off.
  reset();
  await send("rr4e", conv("v", 1));
  for (const a of ACCOUNTS) up.force.set(`${a}|v-x: turn 1`, 429);
  await send("rr4e", conv("v-x", 1), { queueTimeoutMs: 1500 });
  lock("alpha", 1400);
  lock("bravo", 1400);
  const r6 = await send("rr4e", conv("v-y", 1), { queueTimeoutMs: 1000 });
  check(
    "a request that was only held back for a rate and never sent anything: a 429 with a Retry-After",
    r6.status === 429 && Number(r6.headers.get("retry-after")) >= 1,
    `status ${r6.status}, retry-after ${r6.headers.get("retry-after")}`
  );
}

// 6. A client that leaves while it waits is taken out and holds no slot.
{
  reset();
  await send("rr5", conv("g", 1));
  lock("alpha", 3000);
  lock("bravo", 3000);
  const ac = new AbortController();
  const p = send("rr5", conv("g", 2), {}, ac.signal);
  await sleep(200);
  ac.abort();
  const t = Date.now();
  const r = await p;
  check(
    "a client that leaves while waiting for its account is answered 499 at once and holds no slot",
    r.status === 499 && Date.now() - t < 200 && slotsInUse() === 0 && waitingCount("rr5") === 0,
    `status ${r.status}, slots ${slotsInUse()}`
  );
  reset();
  up.force.set("alpha|h: turn 2", 429);
  up.force.set("bravo|h: turn 2", 429);
  await send("rr5b", conv("h", 1));
  const home = servedBy("h: turn 1")!;
  up.force.delete(`${other(home)}|h: turn 2`);
  const ac2 = new AbortController();
  const p2 = send("rr5b", conv("h", 2), {}, ac2.signal);
  await sleep(300);
  ac2.abort();
  const r2 = await p2;
  check(
    "a client that leaves while its turn waits out a 429 is answered 499 and holds no slot",
    r2.status === 499 && slotsInUse() === 0,
    `status ${r2.status}, slots ${slotsInUse()}`
  );
}

// 7. Turns without a pin start on the less busy account.
{
  reset();
  up.holdMs.alpha = up.holdMs.bravo = 1500;
  const a = send("rr6", conv("b1", 1));
  await sleep(30);
  const busyOn = up.calls.at(-1)!.account;
  const idle = other(busyOn);
  await a;
  const hold = [send("rr6", conv("b1", 2))];
  await sleep(30);
  const results: string[] = [];
  for (let n = 1; n <= 4; n++) {
    hold.push(send("rr6", conv(`old${n}`, 4)));
    await sleep(40);
    results.push(up.calls.at(-1)!.account);
  }
  await Promise.all(hold);
  const onBusy = results.filter((x) => x === busyOn).length;
  check(
    "turns without a pin start on the less busy account, like new conversations",
    results[0] === idle && onBusy <= 2,
    results.map((x) => (x === busyOn ? "busy" : "idle")).join(",")
  );
}

// 8. Thirty at once spread evenly.
{
  reset();
  up.holdMs.alpha = up.holdMs.bravo = 500;
  await Promise.all(Array.from({ length: 30 }, (_, i) => send("rr7", conv(`s${i}`, 1))));
  const per = {
    alpha: up.calls.filter((c) => c.account === "alpha").length,
    bravo: up.calls.filter((c) => c.account === "bravo").length,
  };
  check("thirty new conversations at once spread 15 and 15", per.alpha === 15 && per.bravo === 15, JSON.stringify(per));
  check("after them no slot is held and nobody waits", slotsInUse() === 0 && waitingCount("rr7") === 0);
}

// 9. A combo's own wait budget is kept: a full account and a busy combo end inside it.
{
  reset();
  up.holdMs.alpha = up.holdMs.bravo = 2500;
  const cfg = { queueTimeoutMs: 1000, concurrencyPerModel: 1 };
  const held = [send("rr8", conv("x1", 1), cfg), send("rr8", conv("x2", 1), cfg)];
  await sleep(50);
  const t = Date.now();
  const r = await send("rr8", conv("x3", 1), cfg);
  const took = Date.now() - t;
  const text = await r.text();
  await Promise.all(held);
  check(
    "a combo's own wait budget (1 s) is kept: busy after it, a 429 with Retry-After",
    r.status === 429 && took >= 900 && took < 1600 && !!r.headers.get("retry-after"),
    `status ${r.status} after ${took} ms`
  );
  check("the busy sentence says how long the request waited", /waited 1 s; try again in \d+ seconds/.test(text), text.slice(0, 200));
}

// 10. The final answer names the reset once.
{
  reset();
  up.force.set("alpha|r: turn 1", 4290);
  up.force.set("bravo|r: turn 1", 4290);
  const r = await send("rr9", conv("r", 1));
  const text = await r.text();
  const notes = (text.match(/reset after/g) || []).length;
  check(
    "a refusal of every account names its reset once, with a Retry-After",
    r.status === 429 && notes === 1 && Number(r.headers.get("retry-after")) > 0,
    text.slice(0, 220)
  );
}

// 12. Answers about the request, the slot during a stay, odd Retry-After values, the busy words.
{
  const answer = (account: string, status: number, message: string, headers: Record<string, string> = {}) => () =>
    new Response(JSON.stringify({ error: { message, type: "invalid_request_error" } }), {
      status,
      headers: { "content-type": "application/json", "x-trouteai-selected-connection-id": account, ...headers },
    });
  // a. An upstream 400 about the request: to the client at once, no other account, the pin stays.
  reset();
  await send("rr12", conv("e", 1));
  const home = servedBy("e: turn 1")!;
  up.custom.set(`${home}|e: turn 2`, answer(home, 400, "messages: text content blocks must be non-empty"));
  const t = Date.now();
  const r = await send("rr12", conv("e", 2));
  const askedOther = up.calls.some((c) => c.tag === "e: turn 2" && c.account === other(home));
  await send("rr12", conv("e", 3));
  check(
    "an upstream 400 about the request reaches the client at once, no other account is asked, the pin stays",
    r.status === 400 && !askedOther && Date.now() - t < 1000 && servedBy("e: turn 3") === home,
    `${r.status}, other asked ${askedOther}, next turn on ${servedBy("e: turn 3") === home ? "own" : "other"}`
  );
  // b. A request the gateway itself refused before sending (marked): the same.
  up.custom.set(`${home}|e: turn 4`, answer(home, 404, "model not known for this request", { "x-trouteai-request-fault": "1" }));
  const r4 = await send("rr12", conv("e", 4));
  const otherAsked4 = up.calls.some((c) => c.tag === "e: turn 4" && c.account === other(home));
  await send("rr12", conv("e", 5));
  check(
    "a request the gateway refused before sending reaches the client at once, the pin stays",
    r4.status === 404 && !otherAsked4 && servedBy("e: turn 5") === home,
    `${r4.status}, other asked ${otherAsked4}`
  );
  // c. A pinned turn that waits out its account's rate limit holds no slot while it sleeps.
  reset();
  await send("rr12c", conv("s", 1));
  const sHome = servedBy("s: turn 1")!;
  up.force.set(`${sHome}|s: turn 2`, 429);
  const staying = send("rr12c", conv("s", 2));
  await sleep(800);
  const heldWhileSleeping = slotsInUse();
  const rs = await staying;
  check(
    "a pinned turn gives its slot back while it sleeps, and is answered by its account after",
    heldWhileSleeping === 0 && rs.status === 200 && servedBy("s: turn 2") === sHome,
    `slots in use while sleeping ${heldWhileSleeping}, ${rs.status} by ${servedBy("s: turn 2") === sHome ? "own" : "other"}`
  );
  // d. Retry-After 0, negative or not a number: the account is asked again after a second at least.
  for (const value of ["0", "-5", "soon"]) {
    reset();
    await send("rr12d", conv("z", 1));
    const zHome = servedBy("z: turn 1")!;
    up.custom.set(`${zHome}|z: turn 2`, () =>
      new Response(JSON.stringify({ error: { message: "Too many requests", type: "rate_limit_error" } }), {
        status: 429,
        headers: { "content-type": "application/json", "retry-after": value, "x-trouteai-selected-connection-id": zHome },
      })
    );
    const rz = await send("rr12d", conv("z", 2));
    const asks = up.calls.filter((c) => c.tag === "z: turn 2").map((c) => c.at);
    const gap = asks.length > 1 ? asks[1] - asks[0] : -1;
    check(
      `Retry-After "${value}": the account is asked again after a second at least, not at once`,
      rz.status === 200 && gap >= 950,
      `${rz.status}, asks ${asks.length}, gap ${gap} ms`
    );
  }
  // e. A Retry-After of hours on every account: the 429 at once, with that Retry-After.
  reset();
  for (const a of ACCOUNTS) {
    up.custom.set(`${a}|h: turn 1`, () =>
      new Response(JSON.stringify({ error: { message: "Too many requests", type: "rate_limit_error" } }), {
        status: 429,
        headers: { "content-type": "application/json", "retry-after": "7200", "x-trouteai-selected-connection-id": a },
      })
    );
  }
  const th = Date.now();
  const rh = await send("rr12e", conv("h", 1));
  check(
    "a Retry-After of two hours on every account: a 429 at once that names it",
    rh.status === 429 && Date.now() - th < 1500 && Number(rh.headers.get("retry-after")) >= 7000,
    `${rh.status} after ${Date.now() - th} ms, retry-after ${rh.headers.get("retry-after")}`
  );
  // f. The busy words when the slots are paused after a rate limit, not in use.
  reset();
  for (let i = 0; i < ACCOUNTS.length; i++) semaphore.markRateLimited(`combo:rr12f:rr12f-${i}`, 3000);
  const rf = await send("rr12f", conv("b", 1), { queueTimeoutMs: 1000 });
  const text = await rf.text();
  check(
    "busy while the slots are paused after a rate limit: the words say paused, not in use",
    rf.status === 429 && /paused after a rate limit/.test(text) && !/are in use and/.test(text.replace(/0 of the/, "")),
    text.slice(0, 220)
  );
  await sleep(3100);
}

// 11. A day in small: thirty sessions of five turns, accounts that refuse above a rate (six
// starts a second each).
{
  reset();
  up.holdMs.alpha = up.holdMs.bravo = 300;
  up.limit = 6;
  up.windowMs = 1000;
  const GIVE_UP_MS = 37000;
  const stats = { dead: 0, clientErrors: 0, moves: 0, maxWaitMs: 0, waitsOver45: 0, turns: 0 };
  const firstAccount: Record<string, number> = {};
  async function session(i: number) {
    let home: string | undefined;
    for (let turn = 1; turn <= 5; turn++) {
      const tag = `d${i}: turn ${turn}`;
      let refusedSince = 0;
      for (;;) {
        const t = Date.now();
        const r = await send("rr10", conv(`d${i}`, turn));
        if (r.status === 200) {
          const call = up.calls.filter((c) => c.tag === tag && c.status === 200).at(-1)!;
          const wait = call.at - t;
          stats.maxWaitMs = Math.max(stats.maxWaitMs, wait);
          if (wait > 45000) stats.waitsOver45++;
          if (turn === 1) firstAccount[call.account] = (firstAccount[call.account] || 0) + 1;
          if (home && call.account !== home) stats.moves++;
          home = call.account;
          stats.turns++;
          break;
        }
        stats.clientErrors++;
        if (!refusedSince) refusedSince = t;
        if (Date.now() - refusedSince > GIVE_UP_MS) {
          stats.dead++;
          return;
        }
        const ra = Number(r.headers.get("retry-after")) || 1;
        await sleep(Math.min(10, Math.max(1, ra)) * 1000);
      }
      await sleep(250); // the tool runs
    }
  }
  const t0 = Date.now();
  await Promise.all(Array.from({ length: 30 }, (_, i) => session(i)));
  console.log(
    `      day: ${Math.round((Date.now() - t0) / 1000)} s; turns ${stats.turns}/150; upstream 429 ${up.refused}; errors to the tool ${stats.clientErrors}; moves ${stats.moves}; longest wait ${stats.maxWaitMs} ms; first turns ${JSON.stringify(firstAccount)}`
  );
  check("no session gives up", stats.dead === 0, `${stats.dead} gave up`);
  check("no error reaches the tool while an account is usable again within the wait", stats.clientErrors === 0, `${stats.clientErrors} errors`);
  check("no conversation moves for a refusal that ends within the wait", stats.moves === 0, `${stats.moves} moves`);
  // Not exactly even: a new conversation whose least busy account has reached the pace it
  // learned from a refusal starts on the other one, which can take it now.
  check(
    "the first turns spread (no account takes more than 18 of 30)",
    Math.max(firstAccount.alpha || 0, firstAccount.bravo || 0) <= 18,
    JSON.stringify(firstAccount)
  );
  check("nobody waits inside the gateway longer than 45 s", stats.waitsOver45 === 0, `longest ${stats.maxWaitMs} ms`);
  check("after the day no slot is held and nobody waits", slotsInUse() === 0 && waitingCount("rr10") === 0);
}
sticky.clearAllStickyBindings();
console.log(failed ? `${failed} failed` : "all passed");
process.exit(0);
