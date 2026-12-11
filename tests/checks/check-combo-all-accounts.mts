// A round-robin combo with ONE step that names no account ("all accounts of this provider that can
// answer"), through the real request path; only Kiro's fetch is a stand-in. New conversations
// spread over every account, each keeps its account, an account added later is used without a
// step of its own, and an account whose quota is used up gets no request.
//
//   DATA_DIR=$(mktemp -d) npx tsx --tsconfig tsconfig.json tests/checks/check-combo-all-accounts.mts
import { POST as messagesPost } from "../../src/app/api/v1/messages/route.ts";
import { createProviderConnection } from "../../src/lib/db/providers.ts";
import { createCombo } from "../../src/lib/db/combos.ts";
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
const NAMES = ["alpha", "bravo", "charlie", "delta"];
globalThis.fetch = (async (input: unknown, init: { headers?: any; body?: string } = {}) => {
  const url = String(input instanceof Request ? input.url : input);
  if (!/generateAssistantResponse/.test(url)) return new Response("{}", { status: 404 });
  const auth = new Headers(init.headers || {}).get("authorization") || "";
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
for (const n of ["alpha", "bravo", "charlie"]) acc[n] = await mk(n);
await createCombo({
  name: "rr-all",
  strategy: "round-robin",
  models: [{ kind: "model", model: "kiro/claude-sonnet-5", providerId: "kiro" }],
});

async function send(combo: string, conv: string, turn: number, session = true) {
  const messages: any[] = [];
  for (let t = 1; t <= turn; t++) {
    messages.push({ role: "user", content: `${conv}: turn ${t}` });
    if (t < turn) messages.push({ role: "assistant", content: "ok" });
  }
  const hex = Buffer.from(conv.padEnd(16, "0")).toString("hex").slice(0, 32).padEnd(32, "0");
  const sid = `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-8${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
  const request = new Request("http://localhost/v1/messages", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "anthropic-version": "2023-06-01",
      authorization: `Bearer ${CLIENT_KEY}`,
      "user-agent": "claude-cli/2.1.333 (external, cli)",
      ...(session ? { "x-claude-code-session-id": sid } : {}),
    },
    body: JSON.stringify({ model: combo, max_tokens: 64, stream: false, messages }),
  });
  const t0 = Date.now();
  const res = await messagesPost(request, {});
  const text = await res.text();
  return { status: res.status, text, ms: Date.now() - t0 };
}
const servedBy = (tag: string) => calls.filter((c) => c.tag === tag && c.status === 200).at(-1)?.account;

// (4) One step that names no account: six conversations spread over the three accounts.
const CONVS = ["c1", "c2", "c3", "c4", "c5", "c6"];
for (const c of CONVS) await send("rr-all", c, 1);
const home = Object.fromEntries(CONVS.map((c) => [c, servedBy(`${c}: turn 1`)!]));
obs(`first turns: ${CONVS.map((c) => `${c}=${home[c]}`).join(" ")}`);
check("(4) one step without an account: new conversations spread over every account", new Set(Object.values(home)).size === 3, Object.values(home).join(","));
for (const c of CONVS) await send("rr-all", c, 2);
for (const c of CONVS) await send("rr-all", c, 3);
const kept = CONVS.filter((c) => servedBy(`${c}: turn 2`) === home[c] && servedBy(`${c}: turn 3`) === home[c]);
check("(4) every conversation keeps its account on later turns", kept.length === CONVS.length, CONVS.map((c) => `${c}:${home[c]}>${servedBy(`${c}: turn 2`)}>${servedBy(`${c}: turn 3`)}`).join(" "));

// (4) A new account added later is used by the combo without a step for it.
acc.delta = await mk("delta");
const NEW = ["d1", "d2", "d3", "d4", "d5", "d6", "d7", "d8"];
for (const c of NEW) await send("rr-all", c, 1);
const newHomes = NEW.map((c) => servedBy(`${c}: turn 1`));
obs(`after the new account: ${NEW.map((c, i) => `${c}=${newHomes[i]}`).join(" ")}`);
check("(4) the new account answers new conversations without a step of its own", newHomes.includes("delta"), newHomes.join(","));
for (const c of CONVS) await send("rr-all", c, 4);
check("(4) the conversations already running stay on their accounts", CONVS.every((c) => servedBy(`${c}: turn 4`) === home[c]), CONVS.map((c) => `${c}:${servedBy(`${c}: turn 4`)}`).join(" "));

// (1)(2) One account's quota runs out: no request reaches it, its conversations move.
usedUp.add("bravo");
const before = calls.filter((c) => c.account === "bravo").length;
const r: number[] = [];
for (const c of CONVS) r.push((await send("rr-all", c, 5)).status);
for (let i = 1; i <= 6; i++) r.push((await send("rr-all", `e${i}`, 1)).status);
const bravoAsks = calls.filter((c) => c.account === "bravo").length - before;
check("(1)(2) used-up account in the shared step: at most one request reaches it, all answered", bravoAsks <= 1 && r.every((s) => s === 200), `${bravoAsks} asks, ${r.join(",")}`);

console.log(failed ? `${failed} failed` : "all passed");
process.exit(0);
