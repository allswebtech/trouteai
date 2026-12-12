// Accounts whose quota is used up, through the real request path (the Messages route, the combo,
// the account choice and the single-model layer with its marks in the throwaway database). Only
// Kiro's fetch (its answers and its usage answer) is a stand-in. An account that answered Kiro's
// monthly refusal gets no further request until its quota comes back (24 hours when the reset
// date is not known, then the usage sync is asked first; until the date when it is known); a
// combo passes over its step without a wait; with every step used up the client gets one clear
// answer at once.
//
//   DATA_DIR=$(mktemp -d) npx tsx --tsconfig tsconfig.json tests/checks/check-quota-skip.mts
import { POST as messagesPost } from "../../src/app/api/v1/messages/route.ts";
import {
  createProviderConnection,
  getProviderConnectionById,
  updateProviderConnection,
  clearStaleCrashCooldowns,
} from "../../src/lib/db/providers.ts";
import { createCombo } from "../../src/lib/db/combos.ts";
import { setQuotaCache } from "../../src/domain/quotaCache.ts";
import { crc32 } from "../../open-sse/executors/kiro/eventstream.ts";
import { createApiKey } from "../../src/lib/db/apiKeys.ts";

// The /v1 routes check the client's key themselves (an in-process call has no authz proxy
// in front), so the requests carry a real key of the throwaway database.
process.env.API_KEY_SECRET ||= "fake-check-secret-0000000000000000";
const CLIENT_KEY = ((await createApiKey("check client", "check-machine")) as { key: string }).key;

let failed = 0;
const check = (name: string, ok: boolean, detail = "") => {
  if (!ok) failed++;
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`);
};
const obs = (line: string) => console.log(`OBS   ${line}`);


const enc = new TextEncoder();
function frame(eventType: string, payload: unknown): Uint8Array {
  const headerBytes: number[] = [];
  for (const [name, value] of [
    [":event-type", eventType],
    [":message-type", "event"],
    [":content-type", "application/json"],
  ]) {
    const n = enc.encode(name);
    const v = enc.encode(value);
    headerBytes.push(n.length, ...n, 7, v.length >> 8, v.length & 0xff, ...v);
  }
  const body = enc.encode(JSON.stringify(payload));
  const total = 12 + headerBytes.length + body.length + 4;
  const out = new Uint8Array(total);
  const view = new DataView(out.buffer);
  view.setUint32(0, total);
  view.setUint32(4, headerBytes.length);
  view.setUint32(8, crc32(out.slice(0, 8)));
  out.set(headerBytes, 12);
  out.set(body, 12 + headerBytes.length);
  view.setUint32(total - 4, crc32(out.slice(0, total - 4)));
  return out;
}

const usedUp = new Set<string>();
const calls: Array<{ account: string; tag: string; status: number }> = [];
const NAMES = ["alpha", "bravo", "charlie"];
// What Kiro's usage answer (GetUsageLimits) says per account: used of 50, and its reset date.
const usage = new Map<string, { used: number; resetAt: string }>();
const usageAsks: string[] = [];
// Usage asks and chat requests in the order they reached the stand-in.
const events: string[] = [];
globalThis.fetch = (async (input: unknown, init: { headers?: any; body?: string } = {}) => {
  const url = String(input instanceof Request ? input.url : input);
  const h = new Headers(init.headers || {});
  if (/getUsageLimits/i.test(url) || /GetUsageLimits/.test(h.get("x-amz-target") || "")) {
    const who = NAMES.find((n) => (h.get("authorization") || "").includes(`token-${n}`)) ?? "?";
    usageAsks.push(who);
    events.push(`usage:${who}`);
    const u = usage.get(who);
    if (!u) return new Response("{}", { status: 500 });
    return new Response(
      JSON.stringify({
        usageBreakdownList: [
          { resourceType: "CREDIT", currentUsageWithPrecision: u.used, usageLimitWithPrecision: 50 },
        ],
        nextDateReset: u.resetAt,
      }),
      { status: 200, headers: { "content-type": "application/json" } }
    );
  }
  if (!/generateAssistantResponse/.test(url)) return new Response("{}", { status: 404 });
  const auth = h.get("authorization") || "";
  const account = NAMES.find((n) => auth.includes(`token-${n}`)) ?? "?";
  let tag = "";
  try {
    const body = JSON.parse(String(init.body || "{}"));
    tag = String(body?.conversationState?.currentMessage?.userInputMessage?.content ?? "");
  } catch {}
  const m = tag.match(/[a-z]+\d+: turn \d+/);
  tag = m ? m[0] : tag.slice(0, 40);
  if (usedUp.has(account)) {
    calls.push({ account, tag, status: 402 });
    return new Response(
      JSON.stringify({ message: "You have reached the limit.", reason: "MONTHLY_REQUEST_COUNT" }),
      { status: 402, headers: { "content-type": "application/json" } }
    );
  }
  calls.push({ account, tag, status: 200 });
  events.push(`chat:${account}`);
  const frames = [
    frame("assistantResponseEvent", { content: "ok" }),
    frame("contextUsageEvent", { contextUsagePercentage: 1 }),
  ];
  return new Response(
    new ReadableStream({
      start(c) {
        for (const f of frames) c.enqueue(f);
        c.close();
      },
    }),
    { status: 200, headers: { "content-type": "application/vnd.amazon.eventstream" } }
  );
}) as never;

const mk = (name: string) =>
  createProviderConnection({
    provider: "kiro",
    authType: "oauth",
    name,
    accessToken: `fake-token-${name}`,
    refreshToken: `fake-refresh-${name}`,
    isActive: true,
    expiresAt: new Date(Date.now() + 3600_000).toISOString(),
    providerSpecificData: {
      profileArn: "arn:aws:codewhisperer:us-east-1:000000000000:profile/TEST",
      authMethod: "builder-id",
    },
  } as never);
const acc: Record<string, any> = {};
for (const n of NAMES) acc[n] = await mk(n);
const step = (id: string) => ({ kind: "model", model: "kiro/claude-sonnet-5", providerId: "kiro", connectionId: id });
await createCombo({ name: "rr-pinned", strategy: "round-robin", models: NAMES.map((n) => step(acc[n].id)) });
await createCombo({ name: "pr-pinned", strategy: "priority", models: NAMES.map((n) => step(acc[n].id)) });
await createCombo({ name: "rr-solo", strategy: "round-robin", models: [step(acc.charlie.id)] });

async function send(combo: string, conv: string, turn: number) {
  const messages: any[] = [];
  for (let t = 1; t <= turn; t++) {
    messages.push({ role: "user", content: `${conv}: turn ${t}` });
    if (t < turn) messages.push({ role: "assistant", content: "ok" });
  }
  const request = new Request("http://localhost/v1/messages", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "anthropic-version": "2023-06-01",
      authorization: `Bearer ${CLIENT_KEY}`,
      "user-agent": "claude-cli/2.1.333 (external, cli)",
    },
    body: JSON.stringify({ model: combo, max_tokens: 64, stream: false, messages }),
  });
  const t0 = Date.now();
  const res = await messagesPost(request, {});
  const text = await res.text();
  return { status: res.status, text, ms: Date.now() - t0, shouldRetry: res.headers.get("x-should-retry") };
}
const servedBy = (tag: string) => calls.filter((c) => c.tag === tag && c.status === 200).at(-1)?.account;

// Six conversations start on the three accounts.
const CONVS = ["c1", "c2", "c3", "c4", "c5", "c6"];
for (const c of CONVS) await send("rr-pinned", c, 1);
const home = Object.fromEntries(CONVS.map((c) => [c, servedBy(`${c}: turn 1`)!]));
obs(`first turns: ${CONVS.map((c) => `${c}=${home[c]}`).join(" ")}`);

// From now on charlie's monthly quota is used up.
usedUp.add("charlie");
const onCharlie = CONVS.filter((c) => home[c] === "charlie");
const first = onCharlie[0];
const n0 = calls.length;
const r1 = await send("rr-pinned", first, 2);
obs(`the request in hand: upstream calls ${calls.slice(n0).map((c) => `${c.account}:${c.status}`).join(", ")} in ${r1.ms} ms`);
check(
  "(3) a conversation whose account runs out moves to another account at once, no error",
  r1.status === 200 && servedBy(`${first}: turn 2`) !== "charlie" && !!servedBy(`${first}: turn 2`),
  `status ${r1.status}, served by ${servedBy(`${first}: turn 2`)} ${r1.status !== 200 ? r1.text.slice(0, 200) : ""}`
);
const row: any = await getProviderConnectionById(acc.charlie.id);
obs(`charlie in the database: testStatus ${row?.testStatus}, isActive ${row?.isActive}, rateLimitedUntil ${row?.rateLimitedUntil ?? null}, errorCode ${row?.errorCode ?? null}, lastErrorType ${row?.lastErrorType ?? null}`);

// Twenty more requests on both combos: none reaches charlie, none waits.
const before = calls.filter((c) => c.account === "charlie").length;
const later: Array<{ combo: string; conv: string; turn: number }> = [];
for (const c of CONVS) later.push({ combo: "rr-pinned", conv: c, turn: 3 });
for (let i = 1; i <= 8; i++) later.push({ combo: "rr-pinned", conv: `n${i}`, turn: 1 });
for (let i = 1; i <= 6; i++) later.push({ combo: "pr-pinned", conv: `p${i}`, turn: 1 });
const results: Array<{ status: number; ms: number }> = [];
for (const l of later) results.push(await send(l.combo, l.conv, l.turn));
const charlieCalls = calls.filter((c) => c.account === "charlie").length - before;
check("(1)(2) no later request reaches the used-up account (20 requests, both strategies)", charlieCalls === 0, `${charlieCalls} calls to it`);
check("(2) every one of them is answered", results.every((r) => r.status === 200), results.map((r) => r.status).join(","));
const slowest = Math.max(...results.map((r) => r.ms));
check("(2) no wait on its step (slowest request under 500 ms)", slowest < 500, `${slowest} ms`);

// Every step used up: one clear answer, at once, with no request to the account.
const soloBefore = calls.filter((c) => c.account === "charlie").length;
const solo: Array<{ status: number; ms: number; shouldRetry: string | null; text: string }> = [];
for (let i = 1; i <= 3; i++) solo.push(await send("rr-solo", `s${i}`, 1));
obs(`every step used up: ${solo.map((r) => `${r.status}/${r.shouldRetry}/${r.ms}ms`).join(" ")}; the answer: ${solo[0].text.slice(0, 300)}`);
const soloCalls = calls.filter((c) => c.account === "charlie").length - soloBefore;
check("(2) every step used up: no request reaches the account", soloCalls === 0, `${soloCalls} calls`);
check(
  "(2) every step used up: the client hears it at once (under 1.5 s), with x-should-retry false",
  solo.every((r) => r.ms < 1500 && r.status >= 400 && r.shouldRetry === "false"),
  solo.map((r) => `${r.status}/${r.shouldRetry}/${r.ms}ms`).join(" ")
);
check(
  "(2) every step used up: the answer says the quota is used up and when it comes back",
  solo.every((r) => /used up|quota|limit/i.test(r.text) && /back|reset|until|again/i.test(r.text)),
  solo[0].text.slice(0, 200)
);


// (1) How the gateway knows when it comes back. The reset date was not known (no usage sync
// yet): the hold is 24 hours, marked as a guess.
const DAY = 24 * 3600_000;
const rowOf = async (id: string): Promise<any> => getProviderConnectionById(id);
{
  const held = await rowOf(acc.charlie.id);
  const left = new Date(held?.rateLimitedUntil).getTime() - Date.now();
  check("(1) reset date not known: the account is held back for 24 hours", left > DAY - 120_000 && left <= DAY, `${held?.rateLimitedUntil}`);
  check("(1) the hold is a guess and not a broken account (credits exhausted)", held?.testStatus === "unavailable" && held?.lastErrorType === "quota_exhausted" && held?.lastErrorSource === "quota_guess", `${held?.testStatus} ${held?.lastErrorType} ${held?.lastErrorSource}`);
}

// (1) A restart keeps the hold (the crash clean-up does not release it).
clearStaleCrashCooldowns();
{
  const after = await rowOf(acc.charlie.id);
  check("(1) a restart keeps the hold", !!after?.rateLimitedUntil && new Date(after.rateLimitedUntil).getTime() > Date.now(), `${after?.rateLimitedUntil}`);
}

const settle = async (id: string, done: (r: any) => boolean) => {
  for (let i = 0; i < 60; i++) {
    const r = await rowOf(id);
    if (done(r)) return r;
    await new Promise((res) => setTimeout(res, 100));
  }
  return rowOf(id);
};

// (1) The 24 hours end while the quota is still used up: the usage sync is asked for that account
// first, no request goes to it, and it is held until the date the sync gives.
const resetDate = new Date(Date.now() + 10 * DAY).toISOString();
usage.set("charlie", { used: 50, resetAt: resetDate });
await updateProviderConnection(acc.charlie.id, { rateLimitedUntil: new Date(Date.now() - 1000).toISOString() } as never);
{
  const n = calls.length;
  const asks0 = usageAsks.length;
  const rs: number[] = [];
  for (let i = 1; i <= 4; i++) rs.push((await send("rr-pinned", `g${i}`, 1)).status);
  const after = await settle(acc.charlie.id, (r) => r?.lastErrorSource === "quota_reset");
  for (let i = 5; i <= 8; i++) rs.push((await send("rr-pinned", `g${i}`, 1)).status);
  const toCharlie = calls.slice(n).filter((c) => c.account === "charlie").length;
  const asked = usageAsks.slice(asks0).filter((w) => w === "charlie").length;
  check("(1) at the end of the 24 hours the usage sync is asked for the account", asked >= 1, `${asked} usage asks`);
  check("(1) no request goes to the account before or after that answer (it is still used up)", toCharlie === 0 && rs.every((s) => s === 200), `${toCharlie} requests, ${rs.join(",")}`);
  check("(1) the sync gave the reset date: the account is held until it", after?.rateLimitedUntil && new Date(after.rateLimitedUntil).getTime() === new Date(resetDate).getTime() && after?.lastErrorSource === "quota_reset", `${after?.rateLimitedUntil} ${after?.lastErrorSource}`);
}

// (1) The reset date is known (an earlier usage sync read it while quota was left): a refusal
// holds the account until that date. (While the sync shows the quota used up, the quota cache
// already keeps every request away until the date.)
setQuotaCache(acc.charlie.id, "kiro", { credit: { used: 40, total: 50, remaining: 10, resetAt: resetDate } });
await updateProviderConnection(acc.charlie.id, { testStatus: "active", rateLimitedUntil: null, lastErrorType: null, lastErrorSource: null, lastError: null, errorCode: null } as never);
{
  const n = calls.length;
  for (let i = 1; i <= 6; i++) await send("rr-pinned", `k${i}`, 1);
  const r = await rowOf(acc.charlie.id);
  const asks = calls.slice(n).filter((c) => c.account === "charlie").length;
  check("(1) reset date known: a refusal holds the account until that date", new Date(r?.rateLimitedUntil).getTime() === new Date(resetDate).getTime() && r?.lastErrorSource === "quota_reset", `${r?.rateLimitedUntil} ${r?.lastErrorSource}`);
  check("(1) one request found out, no more", asks === 1, `${asks} requests to it`);
}

// (1) An account that 1.1.5 marked "credits exhausted" for the same refusal: at the next start it
// becomes a guessed hold that has ended, so the usage sync is asked before any request.
{
  const old: any = await mk("echo");
  await updateProviderConnection(old.id, { testStatus: "credits_exhausted", lastError: "You have reached the limit.", errorCode: 402, lastErrorType: "quota_exhausted" } as never);
  clearStaleCrashCooldowns();
  const r = await rowOf(old.id);
  check("(1) an old credits-exhausted mark of the monthly refusal becomes a hold the usage sync is asked about", r?.testStatus === "unavailable" && r?.lastErrorSource === "quota_guess" && !!r?.rateLimitedUntil, `${r?.testStatus} ${r?.lastErrorSource} ${r?.rateLimitedUntil}`);
  await updateProviderConnection(old.id, { isActive: false } as never);
}

// (1) A guessed hold ends and the sync shows quota again: the account is used again by itself,
// without a restart.
usedUp.delete("charlie");
usage.set("charlie", { used: 3, resetAt: resetDate });
await updateProviderConnection(acc.charlie.id, { testStatus: "unavailable", rateLimitedUntil: new Date(Date.now() - 1000).toISOString(), lastErrorType: "quota_exhausted", lastErrorSource: "quota_guess" } as never);
{
  const e0 = events.length;
  await send("rr-pinned", "w1", 1);
  const seq = events.slice(e0);
  const asked = seq.indexOf("usage:charlie");
  const firstChat = seq.indexOf("chat:charlie");
  check("(1) the usage sync is asked before any request goes to the account", asked >= 0 && (firstChat === -1 || asked < firstChat), seq.join(" "));
  const after = await settle(acc.charlie.id, (r) => !r?.rateLimitedUntil);
  check("(1) the sync shows quota: the hold ends", !after?.rateLimitedUntil && after?.testStatus === "active", `${after?.testStatus} ${after?.rateLimitedUntil}`);
  const n = calls.length;
  for (let i = 1; i <= 6; i++) await send("rr-pinned", `b${i}`, 1);
  const back = calls.slice(n).filter((c) => c.account === "charlie" && c.status === 200).length;
  check("(1) after its reset the account answers again by itself (new conversations reach it)", back >= 1, calls.slice(n).map((c) => `${c.account}:${c.status}`).join(" "));
  const soloBack = await send("rr-solo", "sb1", 1);
  check("(1) and its one-account combo answers again", soloBack.status === 200, `${soloBack.status}`);
}

console.log(failed ? `${failed} failed` : "all passed");
process.exit(0);
