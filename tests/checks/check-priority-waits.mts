// A priority combo whose every account is cooling down for a short while waits for the first one
// back, inside the wait budget a round-robin combo has (45 s, or the combo's own queue time-out),
// instead of answering 503 at once. A cooling that ends past the budget, a used-up quota, an
// account that is switched off and a client that leaves are answered at once, as before.
// In-process, stand-in accounts; no network. Run from the repository root:
//   sh tests/checks/run.sh check-priority-waits.mts
for (const level of ["log", "info", "debug", "warn"] as const) console[level] = () => {};
const { handleComboChat } = await import("../../open-sse/services/combo.ts");
const { clearAllModelLockouts, isModelLocked, lockModel } =
  await import("../../open-sse/services/accountFallback.ts");

let failed = 0;
const check = (name: string, ok: boolean, detail = "") => {
  if (!ok) failed++;
  process.stdout.write(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}\n`);
};
const logLines: string[] = [];
const note = (level: string) => (tag: string, msg: unknown) =>
  logLines.push(`${level} ${tag} ${String(msg)}`);
const log = { info: note("info"), warn: note("warn"), debug() {}, error: note("error") };

const MODEL = "kiro/claude-opus-5.5";
const RAW = "claude-opus-5.5";
const ACCOUNTS = ["alpha", "bravo"];
const calls: string[] = [];
const off = new Set<string>();

async function handleSingleModel(
  _body: unknown,
  _modelStr: string,
  target: { connectionId?: string }
) {
  const account = String(target?.connectionId);
  calls.push(account);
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
// An account of a compatible provider: the gateway keeps its lock under the provider node id,
// and the availability check reads it there, while a combo step names the node by its prefix.
const NODE = "anthropic-compatible-node-7";
const isModelAvailable = async (_m: string, target: { connectionId?: string }) =>
  !off.has(String(target?.connectionId)) && !isModelLocked(NODE, String(target?.connectionId), RAW);

function send(
  name: string,
  config: Record<string, unknown> = {},
  signal: AbortSignal | null = null,
  strategy = "priority",
  step: { model: string; providerId?: string } = { model: MODEL, providerId: "kiro" }
) {
  return handleComboChat({
    body: { model: name, messages: [{ role: "user", content: `${name}: hi` }], stream: false },
    combo: {
      name,
      strategy,
      models: ACCOUNTS.map((id, i) => ({
        id: `${name}-${i}`,
        kind: "model",
        ...step,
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
const reset = () => {
  calls.length = 0;
  off.clear();
  clearAllModelLockouts();
  logLines.length = 0;
};
async function timed(run: () => Promise<Response>) {
  const at = Date.now();
  const response = await run();
  const text = await response.text();
  return { status: response.status, text, ms: Date.now() - at };
}
const waitLine = () => logLines.some((l) => /cooling down: waiting \d+s for the first one/.test(l));

// 1. Both accounts cool down for about a second: the request waits and the first one answers.
{
  reset();
  lockModel("kiro", "alpha", RAW, "rate_limit", 1200);
  lockModel("kiro", "bravo", RAW, "rate_limit", 1500);
  const r = await timed(() => send("p1"));
  check(
    "1. every account cooling for about a second: the request waits and is answered 200",
    r.status === 200 && calls.join(",") === "alpha" && r.ms >= 1100 && r.ms < 5000,
    `${r.status} after ${r.ms} ms, calls ${calls.join(",") || "none"}`
  );
  check("1. the log says the combo waits for the first account back", waitLine());
}

// 2. The cooling ends past the wait budget: the answer comes at once, as before.
{
  reset();
  lockModel("kiro", "alpha", RAW, "rate_limit", 60_000);
  lockModel("kiro", "bravo", RAW, "rate_limit", 60_000);
  const r = await timed(() => send("p2"));
  check(
    "2. every account cooling for a minute (past the 45 s budget): 503 at once, nothing sent",
    r.status === 503 && r.ms < 1000 && calls.length === 0 && /cooling down/.test(r.text),
    `${r.status} after ${r.ms} ms, calls ${calls.length}`
  );
}

// 3. The combo's own queue time-out is the budget.
{
  reset();
  lockModel("kiro", "alpha", RAW, "rate_limit", 2000);
  lockModel("kiro", "bravo", RAW, "rate_limit", 2000);
  const r = await timed(() => send("p3", { queueTimeoutMs: 1000 }));
  check(
    "3. a combo with a queue time-out of 1 s and accounts cooling for 2 s: 503 at once",
    r.status === 503 && r.ms < 1000 && calls.length === 0,
    `${r.status} after ${r.ms} ms`
  );
}

// 4. One account is switched off: no wait (as round-robin, an account that cannot come back ends it).
{
  reset();
  lockModel("kiro", "alpha", RAW, "rate_limit", 1200);
  off.add("bravo");
  const r = await timed(() => send("p4"));
  check(
    "4. one account cooling, the other switched off: 503 at once, nothing sent",
    r.status === 503 && r.ms < 1000 && calls.length === 0,
    `${r.status} after ${r.ms} ms`
  );
}

// 5. A used-up quota is no short cooling, even when its lock ends soon.
{
  reset();
  lockModel("kiro", "alpha", RAW, "quota_exhausted", 1200);
  lockModel("kiro", "bravo", RAW, "quota_exhausted", 1200);
  const r = await timed(() => send("p5"));
  check(
    "5. every account out of quota: 503 at once, no wait",
    r.status === 503 && r.ms < 1000 && calls.length === 0 && !waitLine(),
    `${r.status} after ${r.ms} ms`
  );
}

// 6. A client that leaves while the combo waits gets 499 at once and nothing is sent.
{
  reset();
  lockModel("kiro", "alpha", RAW, "rate_limit", 3000);
  lockModel("kiro", "bravo", RAW, "rate_limit", 3000);
  const leave = new AbortController();
  setTimeout(() => leave.abort(), 300);
  const r = await timed(() => send("p6", {}, leave.signal));
  check(
    "6. the client leaves during the wait: 499 within a second, nothing sent",
    r.status === 499 && r.ms < 1500 && calls.length === 0,
    `${r.status} after ${r.ms} ms`
  );
}

// 7. Accounts of a compatible provider, named by the node prefix: the wait finds their locks
//    under the node id, as the gateway keeps them (seen on the built server).
{
  reset();
  lockModel(NODE, "alpha", RAW, "rate_limit", 1200);
  lockModel(NODE, "bravo", RAW, "rate_limit", 1500);
  const r = await timed(() => send("p7", {}, null, "priority", { model: `lt7/${RAW}` }));
  check(
    "7. accounts of a compatible provider cooling for about a second: the request waits, 200",
    r.status === 200 && calls.join(",") === "alpha" && r.ms >= 1100 && r.ms < 5000,
    `${r.status} after ${r.ms} ms, calls ${calls.join(",") || "none"}`
  );
}

reset();
process.exit(failed ? 1 : 0);
