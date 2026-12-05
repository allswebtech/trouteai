// A priority combo of two pinned accounts through the same day in small as the round-robin
// check (thirty sessions of five turns, accounts that refuse above a rate): what it logs and
// answers. The waits of the round-robin handler (its tag, a conversation's own account) must not
// reach it; the wait for the first account back when every account cools down does. Run it before
// and after a change to the round-robin handler and compare the DIGEST lines. In-process,
// stand-in accounts.
//
//   DATA_DIR=$(mktemp -d) npx tsx --tsconfig tsconfig.json tests/checks/check-priority-day.mts
import { handleComboChat } from "../../open-sse/services/combo.ts";
import * as semaphore from "../../open-sse/services/rateLimitSemaphore.ts";
import * as sticky from "../../open-sse/services/combo/sessionStickiness.ts";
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

const STRATEGY = "priority";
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
  force: new Map<string, number>(), // "<account>|<tag>" -> status to answer once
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
      strategy: STRATEGY,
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
const reset = () => {
  up.calls.length = 0;
  up.force.clear();
  up.limit = 0;
  up.lockedUntil.alpha = up.lockedUntil.bravo = 0;
  up.starts.alpha = [];
  up.starts.bravo = [];
  up.holdMs.alpha = up.holdMs.bravo = 100;
  up.refused = 0;
  semaphore.resetAll();
  sticky.clearAllStickyBindings();
  clearAllModelLockouts();
  logLines.length = 0;
};

const STRATEGY_NOTE = "priority";
reset();
up.holdMs.alpha = up.holdMs.bravo = 300;
up.limit = 6;
up.windowMs = 1000;
const stats = { errors: 0, turns: 0, dead: 0, byAccount: {} as Record<string, number> };
async function session(i: number) {
  for (let turn = 1; turn <= 5; turn++) {
    let since = 0;
    for (;;) {
      const t = Date.now();
      const r = await send("prio", conv(`d${i}`, turn));
      if (r.status === 200) {
        const a = servedBy(`d${i}: turn ${turn}`)!;
        stats.byAccount[a] = (stats.byAccount[a] || 0) + 1;
        stats.turns++;
        break;
      }
      stats.errors++;
      if (!since) since = t;
      if (Date.now() - since > 37000) {
        stats.dead++;
        return;
      }
      await sleep(Math.min(10, Math.max(1, Number(r.headers.get("retry-after")) || 1)) * 1000);
    }
    await sleep(250);
  }
}
await Promise.all(Array.from({ length: 30 }, (_, i) => session(i)));
// The kinds of lines it logged, numbers taken out, and how many of each kind.
const kinds = new Map<string, number>();
for (const line of logLines) {
  const kind = line.replace(/\d+(\.\d+)?/g, "N").replace(/(alpha|bravo)/g, "X");
  kinds.set(kind, (kinds.get(kind) || 0) + 1);
}
for (const kind of [...kinds.keys()].sort()) console.log(`DIGEST ${kind}`);
console.log(`      ${STRATEGY_NOTE} day: turns ${stats.turns}/150, errors to the tool ${stats.errors}, sessions that gave up ${stats.dead}, by account ${JSON.stringify(stats.byAccount)}, upstream 429 ${up.refused}, log lines ${logLines.length}`);
check("every turn of the priority day is answered", stats.turns === 150 && stats.dead === 0, `${stats.turns}`);
check(
  "no wait of the round-robin handler reaches a priority combo",
  !logLines.some((l) => / COMBO-RR /.test(l) || /Waiting up to|of the conversation:/.test(l))
);
sticky.clearAllStickyBindings();
console.log(failed ? `${failed} failed` : "all passed");
process.exit(0);
