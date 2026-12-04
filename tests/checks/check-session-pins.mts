// The pin of a round-robin conversation keyed by the coding tool's own session header: two
// sessions that start with the same text get a pin each, a session keeps its pin through a
// compacted (changed) first message, a sub-agent has its own pin, and without the header the
// hash of the first user message stays the key. In-process, stand-in accounts.
//
//   DATA_DIR=$(mktemp -d) npx tsx --tsconfig tsconfig.json tests/checks/check-session-pins.mts
import { handleComboChat } from "../../open-sse/services/combo.ts";
import * as semaphore from "../../open-sse/services/rateLimitSemaphore.ts";
import * as sticky from "../../open-sse/services/combo/sessionStickiness.ts";

let failed = 0;
const check = (name: string, ok: boolean, detail = "") => {
  if (!ok) failed++;
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`);
};
const quiet = { info() {}, warn() {}, debug() {}, error() {} };
sticky.__setStickinessHeadroomFetcherForTests(async () => undefined);
sticky.__setStickinessConnectionFetcherForTests(async () => ({}));
sticky.__setStickinessQuotaCheckerForTests(() => false);

const MODEL = "kiro/claude-opus-5.5";
type Msg = { role: string; content: string };
const served: Array<{ tag: string; account: string }> = [];
async function handleSingleModel(body: Record<string, unknown>, _m: string, target: { connectionId?: string }) {
  const messages = body.messages as Msg[];
  const tag = messages[messages.length - 1].content;
  const account = String(target?.connectionId);
  served.push({ tag, account });
  return new Response(
    JSON.stringify({ id: "msg_x", type: "message", role: "assistant", model: MODEL, content: [{ type: "text", text: "ok" }], stop_reason: "end_turn", usage: { input_tokens: 1, output_tokens: 1 } }),
    { status: 200, headers: { "content-type": "application/json", "x-trouteai-selected-connection-id": account } }
  );
}
const SESSION_A = "0f3c2a51-7d1e-4c2b-9a77-1d2e3f405162";
const SESSION_B = "8b1d9e02-4a6f-4e3c-8d11-a2b3c4d5e6f7";
const AGENT = "c41f0e9a7b2d4e1f";
function send(messages: Msg[], headers: Record<string, string> | null) {
  return handleComboChat({
    body: { model: "pins", messages, stream: false },
    combo: {
      name: "pins",
      strategy: "round-robin",
      models: ["alpha", "bravo"].map((id, i) => ({ id: `pins-${i}`, kind: "model", model: MODEL, providerId: "kiro", connectionId: id })),
      config: {},
    },
    handleSingleModel: handleSingleModel as never,
    isModelAvailable: async () => true,
    log: quiet,
    settings: {},
    allCombos: [],
    signal: null,
    conversationKey: headers ? sticky.conversationKeyFromHeaders(new Headers(headers)) : null,
  } as never) as Promise<Response>;
}
const by = (tag: string) => served.filter((s) => s.tag === tag).at(-1)?.account;
const turns = (first: string, n: number, tag: string): Msg[] => {
  const out: Msg[] = [{ role: "user", content: first }];
  for (let t = 2; t <= n; t++) out.push({ role: "assistant", content: "ok" }, { role: "user", content: t === n ? tag : `${tag} (earlier ${t})` });
  return n === 1 ? [{ role: "user", content: tag }] : out;
};

// 0. The key: from the session header (and the agent id), never the header itself.
{
  const a = sticky.conversationKeyFromHeaders(new Headers({ "x-claude-code-session-id": SESSION_A }));
  const sub = sticky.conversationKeyFromHeaders(new Headers({ "x-claude-code-session-id": SESSION_A, "x-claude-code-agent-id": AGENT }));
  const plain = sticky.conversationKeyFromHeaders({ "X-Claude-Code-Session-Id": SESSION_A });
  check("the key comes from the session header, also from a plain header object", !!a && a === plain, `${a} ${plain}`);
  check("a sub-agent's key differs from its session's", !!sub && sub !== a);
  check("the key does not carry the header's value", !!a && !a.includes(SESSION_A.slice(0, 8)));
  check("no header, no key", sticky.conversationKeyFromHeaders(new Headers({})) === null && sticky.conversationKeyFromHeaders(null) === null);
}

// 1. Two sessions that start with the same text get a pin each.
{
  sticky.clearAllStickyBindings();
  semaphore.resetAll();
  await send([{ role: "user", content: "same start" }], { "x-claude-code-session-id": SESSION_A });
  const accA = served.at(-1)!.account;
  await send([{ role: "user", content: "same start" }], { "x-claude-code-session-id": SESSION_B });
  const accB = served.at(-1)!.account;
  check("two sessions with the same first message start on two accounts (a pin each)", accA !== accB, `${accA} ${accB}`);
  for (let t = 2; t <= 4; t++) {
    await send(turns("same start", t, `A${t}`), { "x-claude-code-session-id": SESSION_A });
    await send(turns("same start", t, `B${t}`), { "x-claude-code-session-id": SESSION_B });
  }
  check(
    "each session's later turns stay on its own account",
    [2, 3, 4].every((t) => by(`A${t}`) === accA && by(`B${t}`) === accB),
    [2, 3, 4].map((t) => `${by(`A${t}`)}/${by(`B${t}`)}`).join(" ")
  );
}

// 2. A session keeps its pin when its first message changes (the tool compacted it).
{
  sticky.clearAllStickyBindings();
  await send([{ role: "user", content: "before compact" }], { "x-claude-code-session-id": SESSION_A });
  const home = served.at(-1)!.account;
  // two other sessions start, so the account used least recently is now the OTHER one: a turn
  // placed anew would land there
  await send([{ role: "user", content: "x" }], { "x-claude-code-session-id": SESSION_B });
  await send([{ role: "user", content: "y" }], { "x-claude-code-session-id": `${SESSION_B}-2` });
  await send([{ role: "user", content: "summary of the conversation so far" }, { role: "assistant", content: "ok" }, { role: "user", content: "after compact" }], { "x-claude-code-session-id": SESSION_A });
  check("after a compact the session stays on its account", by("after compact") === home, `${home} -> ${by("after compact")}`);
}

// 3. A sub-agent has its own pin beside its parent's.
{
  sticky.clearAllStickyBindings();
  await send([{ role: "user", content: "parent" }], { "x-claude-code-session-id": SESSION_A });
  const parent = served.at(-1)!.account;
  await send([{ role: "user", content: "sub task" }], { "x-claude-code-session-id": SESSION_A, "x-claude-code-agent-id": AGENT });
  const sub = served.at(-1)!.account;
  check("a sub-agent starts on its own (least busy) account, not on its parent's pin", sub !== parent, `${parent} ${sub}`);
  await send(turns("parent", 2, "parent 2"), { "x-claude-code-session-id": SESSION_A });
  await send(turns("sub task", 2, "sub 2"), { "x-claude-code-session-id": SESSION_A, "x-claude-code-agent-id": AGENT });
  check("parent and sub-agent each stay on their own account", by("parent 2") === parent && by("sub 2") === sub);
}

// 4. No header: the first message's hash is the key, as before.
{
  sticky.clearAllStickyBindings();
  await send([{ role: "user", content: "shared text" }], null);
  const first = served.at(-1)!.account;
  await send([{ role: "user", content: "shared text" }], null);
  check("without the header two equal first messages share one pin (as before)", served.at(-1)!.account === first);
  await send([{ role: "user", content: "changed first" }, { role: "assistant", content: "ok" }, { role: "user", content: "nohdr 2" }], null);
  check("without the header a changed first message is a new conversation (as before)", !!by("nohdr 2"));
}
sticky.clearAllStickyBindings();
console.log(failed ? `${failed} failed` : "all passed");
process.exit(0);
