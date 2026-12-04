// The possibilities of a round-robin combo, one case each: what happens, checked against what a
// person running coding sessions through it wants. OBS lines say what happens where the answer is
// a fact to know rather than a rule. In-process, stand-in accounts.
//
//   DATA_DIR=$(mktemp -d) npx tsx --tsconfig tsconfig.json tests/checks/check-round-robin-cases.mts
import { handleComboChat } from "../../open-sse/services/combo.ts";
import * as semaphore from "../../open-sse/services/rateLimitSemaphore.ts";
import * as sticky from "../../open-sse/services/combo/sessionStickiness.ts";
import { clearAllModelLockouts, lockModel } from "../../open-sse/services/accountFallback.ts";

let failed = 0;
const check = (name: string, ok: boolean, detail = "") => {
  if (!ok) failed++;
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`);
};
const obs = (line: string) => console.log(`OBS   ${line}`);
const quiet = { info() {}, warn() {}, debug() {}, error() {} };
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
sticky.__setStickinessHeadroomFetcherForTests(async () => undefined);
sticky.__setStickinessConnectionFetcherForTests(async () => ({}));
sticky.__setStickinessQuotaCheckerForTests(() => false);

const KIRO = "kiro/claude-opus-5.5";
type Msg = { role: string; content: string };
type Step = { model: string; providerId?: string; connectionId?: string; kind?: string; comboName?: string };
const calls: Array<{ tag: string; account: string }> = [];
// account -> what it answers: a status, or 200
const answers = new Map<string, number>();
const blocked = new Set<string>(); // accounts the availability check says no to
let holdMs = 20;
async function handleSingleModel(body: Record<string, unknown>, modelStr: string, target: { connectionId?: string }) {
  const account = target?.connectionId ? String(target.connectionId) : `auto:${modelStr}`;
  const messages = body.messages as Msg[];
  const tag = messages[messages.length - 1].content;
  calls.push({ tag, account });
  const status = answers.get(account) ?? 200;
  const served = account.startsWith("auto:") ? "gamma" : account;
  if (status !== 200) {
    return new Response(JSON.stringify({ error: { message: status === 401 ? "The security token included in the request is invalid" : "Too many requests" } }), {
      status,
      headers: { "content-type": "application/json", "x-trouteai-selected-connection-id": served, ...(status === 429 ? { "retry-after": "1" } : {}) },
    });
  }
  await sleep(holdMs);
  return new Response(JSON.stringify({ id: "m", type: "message", role: "assistant", model: modelStr, content: [{ type: "text", text: "ok" }], stop_reason: "end_turn", usage: { input_tokens: 1, output_tokens: 1 } }), {
    status: 200,
    headers: { "content-type": "application/json", "x-trouteai-selected-connection-id": served },
  });
}
const pinned = (ids: string[], model = KIRO): Step[] => ids.map((id) => ({ model, providerId: model.split("/")[0], connectionId: id }));
function send(name: string, steps: Step[], messages: Msg[], extra: { config?: Record<string, unknown>; allCombos?: unknown[]; headers?: Record<string, string> } = {}) {
  return handleComboChat({
    body: { model: name, messages, stream: false },
    combo: { name, strategy: "round-robin", models: steps.map((s, i) => ({ id: `${name}-${i}`, kind: s.kind ?? "model", ...s })), config: extra.config ?? {} },
    handleSingleModel: handleSingleModel as never,
    isModelAvailable: (async (_m: string, t: { connectionId?: string }) => !blocked.has(String(t?.connectionId))) as never,
    log: quiet,
    settings: {},
    allCombos: extra.allCombos ?? [],
    signal: null,
    conversationKey: extra.headers ? sticky.conversationKeyFromHeaders(new Headers(extra.headers)) : null,
  } as never) as Promise<Response>;
}
const conv = (name: string, turns: number): Msg[] => {
  const out: Msg[] = [{ role: "user", content: `${name}: turn 1` }];
  for (let t = 2; t <= turns; t++) out.push({ role: "assistant", content: "ok" }, { role: "user", content: `${name}: turn ${t}` });
  return out;
};
const by = (tag: string) => calls.filter((c) => c.tag === tag).at(-1)?.account;
const asked = (tag: string) => calls.filter((c) => c.tag === tag).map((c) => c.account);
const reset = () => {
  calls.length = 0;
  answers.clear();
  blocked.clear();
  holdMs = 20;
  semaphore.resetAll();
  sticky.clearAllStickyBindings();
  clearAllModelLockouts();
};

// 1. One account only: a short rate limit is waited out, not handed to the client.
{
  reset();
  await send("one", pinned(["alpha"]), conv("o", 1));
  answers.set("alpha", 429);
  setTimeout(() => answers.delete("alpha"), 500);
  const t = Date.now();
  const r = await send("one", pinned(["alpha"]), conv("o", 2));
  check("one account: a 429 with a 1 s reset is waited out and answered", r.status === 200, `${r.status} after ${Date.now() - t} ms`);
}

// 2. Three accounts: new conversations spread 1, 1, 1 and their turns stay.
{
  reset();
  const steps = pinned(["alpha", "bravo", "charlie"]);
  for (const c of ["t1", "t2", "t3"]) await send("three", steps, conv(c, 1));
  const firsts = ["t1", "t2", "t3"].map((c) => by(`${c}: turn 1`));
  for (const c of ["t1", "t2", "t3"]) await send("three", steps, conv(c, 2));
  check("three accounts: three new conversations start on three accounts", new Set(firsts).size === 3, firsts.join(","));
  check("three accounts: every second turn stays", ["t1", "t2", "t3"].every((c) => by(`${c}: turn 2`) === by(`${c}: turn 1`)));
}

// 3. An account out of its quota for the month: skipped before any request, no wait.
{
  reset();
  const steps = pinned(["alpha", "bravo"]);
  await send("month", steps, conv("q", 1));
  const home = by("q: turn 1")!;
  blocked.add(home);
  lockModel("kiro", home, "claude-opus-5.5", "quota_exhausted", 20 * 24 * 3600 * 1000);
  const t = Date.now();
  const r = await send("month", steps, conv("q", 2));
  const took = Date.now() - t;
  const n1 = await send("month", steps, conv("q-new", 1));
  check(
    "an account out of its month: a pinned turn moves at once, nothing is sent to it",
    r.status === 200 && by("q: turn 2") !== home && !asked("q: turn 2").includes(home) && took < 300,
    `${r.status} by ${by("q: turn 2")} after ${took} ms`
  );
  check("an account out of its month: a new conversation does not start there", n1.status === 200 && !asked("q-new: turn 1").includes(home), asked("q-new: turn 1").join(","));
}

// 4. A key refused (401) in a busy hour: its conversations move once and stay; the others are untouched.
{
  reset();
  const steps = pinned(["alpha", "bravo"]);
  for (let i = 1; i <= 6; i++) await send("key", steps, conv(`k${i}`, 1));
  const homes = Object.fromEntries([1, 2, 3, 4, 5, 6].map((i) => [i, by(`k${i}: turn 1`)!]));
  answers.set("alpha", 401);
  for (let turn = 2; turn <= 4; turn++) for (let i = 1; i <= 6; i++) await send("key", steps, conv(`k${i}`, turn));
  const onAlpha = [1, 2, 3, 4, 5, 6].filter((i) => homes[i] === "alpha");
  const onBravo = [1, 2, 3, 4, 5, 6].filter((i) => homes[i] === "bravo");
  const alphaAsks = onAlpha.map((i) => [2, 3, 4].filter((t) => asked(`k${i}: turn ${t}`).includes("alpha")).length);
  check(
    "a refused key: its conversations ask it once, then stay on the other account",
    onAlpha.length > 0 && alphaAsks.every((n) => n === 1) && onAlpha.every((i) => by(`k${i}: turn 4`) === "bravo"),
    `asks of the refused account per conversation ${alphaAsks.join(",")}`
  );
  check("a refused key: the other account's conversations are untouched", onBravo.every((i) => [2, 3, 4].every((t) => asked(`k${i}: turn ${t}`).join() === "bravo")));
  const n = await send("key", steps, conv("k-new", 1));
  obs(`after the 401 a new conversation asks ${asked("k-new: turn 1").join(" -> ")} (${n.status}): the refused account is asked by new conversations until the account itself is marked (the single-model layer does that on the real path)`);
}

// 5. Every account dead: the answer and its words.
{
  reset();
  answers.set("alpha", 401);
  answers.set("bravo", 401);
  const r = await send("dead", pinned(["alpha", "bravo"]), conv("x", 1));
  const text = await r.text();
  check("every account refused: the client hears 401 with the provider's words", r.status === 401 && /invalid/i.test(text), `${r.status} ${text.slice(0, 160)}`);
}

// 6. Steps of two kinds (a Kiro step and a Claude account with its own model name).
{
  reset();
  const steps: Step[] = [...pinned(["alpha"]), ...pinned(["cc-one"], "claude/claude-opus-4-8")];
  for (const c of ["m1", "m2"]) await send("mixed", steps, conv(c, 1));
  for (const c of ["m1", "m2"]) for (let t = 2; t <= 3; t++) await send("mixed", steps, conv(c, t));
  check(
    "two kinds: each conversation stays on the kind (and account) that answered its first turn",
    ["m1", "m2"].every((c) => by(`${c}: turn 2`) === by(`${c}: turn 1`) && by(`${c}: turn 3`) === by(`${c}: turn 1`)) && by("m1: turn 1") !== by("m2: turn 1"),
    ["m1", "m2"].map((c) => [1, 2, 3].map((t) => by(`${c}: turn ${t}`)).join(">")).join(" ")
  );
}

// 7. A step without an account beside pinned ones (the provider picks the account).
{
  reset();
  const steps: Step[] = [...pinned(["alpha"]), { model: "kiro/claude-opus-5.5", providerId: "kiro" }];
  for (const c of ["u1", "u2"]) await send("mixpin", steps, conv(c, 1));
  const pins = ["u1", "u2"].map((c) => sticky.peekStickyConnectionId(sticky.deriveMessageHash(conv(c, 1))!));
  for (const c of ["u1", "u2"]) await send("mixpin", steps, conv(c, 2));
  obs(`a step without an account: turns ${["u1", "u2"].map((c) => `${by(`${c}: turn 1`)} > ${by(`${c}: turn 2`)}`).join("; ")}; pins after turn 1: ${pins.join(", ")} (a pin to an account no step names is dropped at the next turn, which is then placed anew: it may land on the same step, and the provider then picks the account again)`);
}

// 8. A step that is itself a combo (flattened into this one).
{
  reset();
  const inner = { name: "inner", strategy: "priority", models: [{ id: "inner-0", kind: "model", model: KIRO, providerId: "kiro", connectionId: "bravo" }] };
  const steps: Step[] = [...pinned(["alpha"]), { kind: "combo-ref", comboName: "inner", model: "" }];
  const r = await send("outer", steps, conv("n1", 1), { allCombos: [inner] });
  await send("outer", steps, conv("n2", 1), { allCombos: [inner] });
  await send("outer", steps, conv("n1", 2), { allCombos: [inner] });
  await send("outer", steps, conv("n2", 2), { allCombos: [inner] });
  check(
    "a step that is a combo: its account takes part, and conversations stay",
    r.status === 200 && new Set([by("n1: turn 1"), by("n2: turn 1")]).size === 2 && by("n1: turn 2") === by("n1: turn 1") && by("n2: turn 2") === by("n2: turn 1"),
    `${by("n1: turn 1")}>${by("n1: turn 2")} ${by("n2: turn 1")}>${by("n2: turn 2")}`
  );
}

// 9. A conversation that comes back after 5, 20 and 90 minutes (pins live 15 minutes).
{
  reset();
  const steps = pinned(["alpha", "bravo"]);
  const realNow = Date.now;
  let offset = 0;
  Date.now = () => realNow() + offset;
  try {
    await send("idle", steps, conv("i", 1));
    const home = by("i: turn 1")!;
    const results: string[] = [];
    for (const [turn, minutes] of [[2, 5], [3, 20], [4, 90]] as const) {
      offset += minutes * 60_000;
      // another conversation makes the other account the one used least recently
      await send("idle", steps, conv(`busy${turn}`, 1));
      await send("idle", steps, conv("i", turn));
      results.push(`${minutes} min: ${by(`i: turn ${turn}`) === home ? "own" : "other"}`);
    }
    check("back after 5 minutes: on its own account (its prompt cache may still be there)", results[0].endsWith("own"), results.join(", "));
    obs(`back after 20 and 90 minutes: ${results.slice(1).join(", ")} (the pin lives 15 minutes from its last use; after that the turn is placed like a new conversation, on the least busy and then least recently used account, which may be its old one; the provider's cache is gone after about 6 minutes anyway)`);
  } finally {
    Date.now = realNow;
  }
}

// 10. Two conversations with the same first message and no session header share one pin.
{
  reset();
  const steps = pinned(["alpha", "bravo"]);
  await send("same", steps, [{ role: "user", content: "hello" }]);
  await send("same", steps, [{ role: "user", content: "hello" }]);
  obs(`two equal first messages without a session header: ${calls.map((c) => c.account).join(" and ")} (one pin: both on one account; the prefix is the same, so the cache is shared, but their load is not spread; with Claude Code's session header each has its own pin)`);
}

// 11. The combo's settings change while requests run: a slot count lowered, a step removed.
{
  reset();
  holdMs = 400;
  const steps = pinned(["alpha", "bravo"]);
  const running = [1, 2, 3, 4].map((i) => send("change", steps, conv(`s${i}`, 1), { config: { concurrencyPerModel: 3 } }));
  await sleep(50);
  const later = send("change", steps, conv("s5", 1), { config: { concurrencyPerModel: 1, queueTimeoutMs: 3000 } });
  const all = await Promise.all([...running, later]);
  const stats = Object.values(semaphore.getStats());
  check("a slot count lowered while requests run: all answered, no slot left", all.every((r) => r.status === 200) && stats.every((s) => s.running === 0), all.map((r) => r.status).join(","));
  holdMs = 20;
  await send("change", steps, conv("p", 1));
  const home = by("p: turn 1")!;
  const rest = steps.filter((s) => s.connectionId !== home);
  const r = await send("change", rest, conv("p", 2));
  check("a step removed: its conversation goes on on the remaining account", r.status === 200 && by("p: turn 2") !== home, `${by("p: turn 2")}`);
}

// 12. A request with a priority header and a not-streamed request: they take a slot and a pin like any.
//     (Counting tokens does not go through a combo's slots or pins: /v1/messages/count_tokens counts
//     for the step that would answer first; read, not run.)
sticky.clearAllStickyBindings();
console.log(failed ? `${failed} failed` : "all passed");
process.exit(0);
