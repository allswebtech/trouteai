// A round-robin combo of two accounts whose one key is refused (401) from some moment on, through
// the real request path: the Messages route, the combo, the account choice and the single-model
// layer with its marks in the (throwaway) database. Only the upstream's fetch is a stand-in.
// The request in hand is answered by the other account; the refused account gets no further
// request from any conversation; its conversations move once and stay, the others are untouched;
// and when it is the only account the client hears the 401 with x-should-retry false at once.
//
//   DATA_DIR=$(mktemp -d) npx tsx --tsconfig tsconfig.json tests/checks/check-round-robin-refused-key.mts
import { POST as messagesPost } from "../../src/app/api/v1/messages/route.ts";
import { createProviderConnection, getProviderConnectionById } from "../../src/lib/db/providers.ts";
import { createCombo } from "../../src/lib/db/combos.ts";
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

const KEY = { alpha: "sk-ant-api03-fake-alpha-0000", bravo: "sk-ant-api03-fake-bravo-0000" };
const refused = new Set<string>();
const calls: Array<{ account: string; tag: string; status: number }> = [];
const accountOf = (key: string | null) =>
  key === KEY.alpha ? "alpha" : key === KEY.bravo ? "bravo" : `other:${String(key).slice(0, 12)}`;

globalThis.fetch = (async (input: unknown, init: { headers?: any; body?: string } = {}) => {
  const url = String(input instanceof Request ? input.url : input);
  if (!(url.startsWith("https://api.anthropic.com/") && /\/v1\/messages(\?|$)/.test(url))) {
    return new Response("{}", { status: 404 });
  }
  const headers = new Headers(init.headers || {});
  const account = accountOf(headers.get("x-api-key"));
  const body = JSON.parse(String(init.body || "{}"));
  const last = body.messages?.[body.messages.length - 1];
  const tag = typeof last?.content === "string" ? last.content : (last?.content?.[0]?.text ?? "");
  if (refused.has(account)) {
    calls.push({ account, tag, status: 401 });
    return new Response(
      JSON.stringify({ type: "error", error: { type: "authentication_error", message: "invalid x-api-key" } }),
      { status: 401, headers: { "content-type": "application/json" } }
    );
  }
  calls.push({ account, tag, status: 200 });
  return new Response(
    JSON.stringify({
      id: "msg_fake",
      type: "message",
      role: "assistant",
      model: body.model,
      content: [{ type: "text", text: "ok" }],
      stop_reason: "end_turn",
      stop_sequence: null,
      usage: { input_tokens: 3, output_tokens: 1 },
    }),
    { headers: { "content-type": "application/json" } }
  );
}) as never;

const alpha: any = await createProviderConnection({ provider: "anthropic", authType: "apikey", name: "alpha", apiKey: KEY.alpha, isActive: true });
const bravo: any = await createProviderConnection({ provider: "anthropic", authType: "apikey", name: "bravo", apiKey: KEY.bravo, isActive: true });
const step = (id: string) => ({ kind: "model", model: "anthropic/claude-sonnet-5", providerId: "anthropic", connectionId: id });
await createCombo({ name: "rr-two", strategy: "round-robin", models: [step(alpha.id), step(bravo.id)] });
await createCombo({ name: "rr-solo", strategy: "round-robin", models: [step(alpha.id)] });

async function send(combo: string, conv: string, turn: number) {
  const messages: any[] = [];
  for (let t = 1; t <= turn; t++) {
    messages.push({ role: "user", content: `${conv}: turn ${t}` });
    if (t < turn) messages.push({ role: "assistant", content: "ok" });
  }
  const request = new Request("http://localhost/v1/messages", {
    method: "POST",
    headers: { "content-type": "application/json", "anthropic-version": "2023-06-01", authorization: `Bearer ${CLIENT_KEY}`, "user-agent": "claude-cli/2.1.333 (external, cli)" },
    body: JSON.stringify({ model: combo, max_tokens: 64, stream: false, messages }),
  });
  const t0 = Date.now();
  const res = await messagesPost(request, {});
  const text = await res.text();
  return { status: res.status, text, ms: Date.now() - t0, shouldRetry: res.headers.get("x-should-retry") };
}
const servedBy = (tag: string) => calls.filter((c) => c.tag === tag && c.status === 200).at(-1)?.account;

// Six conversations start, three on each account.
const CONVS = ["c1", "c2", "c3", "c4", "c5", "c6"];
for (const c of CONVS) await send("rr-two", c, 1);
const home = Object.fromEntries(CONVS.map((c) => [c, servedBy(`${c}: turn 1`)!]));
const onAlpha = CONVS.filter((c) => home[c] === "alpha");
const onBravo = CONVS.filter((c) => home[c] === "bravo");
obs(`first turns: ${CONVS.map((c) => `${c}=${home[c]}`).join(" ")}`);

// From now on alpha's key is refused.
refused.add("alpha");

// (1) The request in hand: a turn of a conversation pinned to alpha.
const first = onAlpha[0];
const callsBeforeFirst = calls.length;
const r1 = await send("rr-two", first, 2);
obs(`the request in hand: upstream calls ${calls.slice(callsBeforeFirst).map((c) => `${c.account}:${c.status}`).join(", ")} in ${r1.ms} ms`);
check(
  "(1) the request in hand is answered by the other account",
  r1.status === 200 && servedBy(`${first}: turn 2`) === "bravo",
  `status ${r1.status}, served by ${servedBy(`${first}: turn 2`)}, ${r1.ms} ms ${r1.status !== 200 ? r1.text.slice(0, 160) : ""}`
);
const row: any = await getProviderConnectionById(alpha.id);
obs(`the refused account in the database: testStatus ${row?.testStatus}, isActive ${row?.isActive}, rateLimitedUntil ${row?.rateLimitedUntil ?? null}, errorCode ${row?.errorCode ?? null}`);

// (2)+(3) The next twenty requests of every conversation (and new ones).
const alphaCallsBefore = calls.filter((c) => c.account === "alpha").length;
const later: Array<{ conv: string; turn: number }> = [];
for (const c of CONVS) if (c !== first) later.push({ conv: c, turn: 2 });
for (const c of CONVS) later.push({ conv: c, turn: 3 });
for (let i = 1; i <= 9; i++) later.push({ conv: `n${i}`, turn: 1 });
const statuses: number[] = [];
for (const { conv, turn } of later.slice(0, 20)) statuses.push((await send("rr-two", conv, turn)).status);
const alphaCalls = calls.filter((c) => c.account === "alpha").length - alphaCallsBefore;
check("(2) no later request of any conversation is sent to the refused account (20 requests)", alphaCalls === 0, `${alphaCalls} calls to it; statuses ${[...new Set(statuses)].join(",")}`);
check("(2) every one of them is answered", statuses.every((s) => s === 200), statuses.join(","));
const movedOnce = onAlpha.every((c) => [2, 3].every((t) => servedBy(`${c}: turn ${t}`) === "bravo"));
const alphaAsksPerConv = onAlpha.map((c) => calls.filter((x) => x.account === "alpha" && x.tag.startsWith(`${c}:`) && x.status === 401).length);
check("(3) the refused account's conversations move once and stay", movedOnce && alphaAsksPerConv.every((n) => n <= 1), `asks of the refused account per conversation ${alphaAsksPerConv.join(",")}`);
check("(3) the other account's conversations are untouched", onBravo.every((c) => [2, 3].every((t) => servedBy(`${c}: turn ${t}`) === "bravo")));

// (4) It is the only account: the 401 with x-should-retry false, at once, every time.
const soloBefore = calls.filter((c) => c.account === "alpha").length;
const solo: Array<{ status: number; ms: number; shouldRetry: string | null; text: string }> = [];
for (let i = 1; i <= 3; i++) solo.push(await send("rr-solo", `s${i}`, 1));
check(
  "(4) only account: the client gets 401 with x-should-retry false at once, every time",
  solo.every((r) => r.status === 401 && r.shouldRetry === "false" && r.ms < 1500),
  solo.map((r) => `${r.status}/${r.shouldRetry}/${r.ms}ms`).join(" ")
);
obs(`only account: upstream calls to it over the three requests ${calls.filter((c) => c.account === "alpha").length - soloBefore}; the answer: ${solo[0].text.slice(0, 200)}`);

console.log(failed ? `${failed} failed` : "all passed");
process.exit(0);
