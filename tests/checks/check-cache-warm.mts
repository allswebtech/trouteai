// Keeping the prompt cache warm: with SEVERAL accounts of one provider, two conversations are
// sent turn by turn, interleaved. The fake Claude service keeps, per account, the prompt up to
// every cache mark and counts what each request finds again. Every turn of one conversation must
// reach the account that holds its prefix, with the same content in the same order, and nothing
// the gateway adds (system text, tools, headers that change per request) may change the prefix.
// In-process, fetch replaced. Run from the repository root:
//   DATA_DIR=$(mktemp -d) npx tsx --tsconfig tsconfig.json tests/checks/check-cache-warm.mts
import { POST as messagesPost } from "../../src/app/api/v1/messages/route.ts";
import { createProviderConnection } from "../../src/lib/db/providers.ts";
import { createApiKey } from "../../src/lib/db/apiKeys.ts";

// The /v1 routes check the client's key themselves (an in-process call has no authz proxy
// in front), so the requests carry a real key of the throwaway database.
process.env.API_KEY_SECRET ||= "fake-check-secret-0000000000000000";
const CLIENT_KEY = ((await createApiKey("check client", "check-machine")) as { key: string }).key;

const write = (line: string) => process.stdout.write(line + "\n");
for (const k of ["log", "info", "warn", "debug", "error"] as const) console[k] = () => {};
let failed = 0;
const check = (name: string, ok: boolean, detail = "") => {
  if (!ok) failed++;
  write(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`);
};

const tok = (chars: number) => Math.ceil(chars / 4);
const withoutMark = (block: Record<string, unknown>) => {
  const { cache_control, ...rest } = block;
  return JSON.stringify(rest);
};

// ---- the fake Claude service: what it would have cached, per account --------------------------
type CacheFigures = { read: number; write: number; uncached: number; lastMark: number; total: number };
const claudeStore = new Map<string, Set<string>>();
function claudeCache(account: string, body: any): CacheFigures {
  const segments: Array<{ text: string; mark: boolean }> = [];
  for (const t of body.tools || []) segments.push({ text: withoutMark(t), mark: !!t.cache_control });
  const system = typeof body.system === "string" ? [{ type: "text", text: body.system }] : body.system;
  for (const b of system || []) {
    // The billing line changes with every request by design; the service does not cache it.
    if (/^x-anthropic-billing-header:/.test(String(b.text || ""))) continue;
    segments.push({ text: withoutMark(b), mark: !!b.cache_control });
  }
  for (const m of body.messages || []) {
    segments.push({ text: `<${m.role}>`, mark: false });
    const content = typeof m.content === "string" ? [{ type: "text", text: m.content }] : m.content;
    for (const b of content || []) segments.push({ text: withoutMark(b), mark: !!b.cache_control });
  }
  const store = claudeStore.get(account) ?? new Set<string>();
  claudeStore.set(account, store);
  let prompt = "";
  let read = 0;
  let lastMark = 0;
  const marked: string[] = [];
  for (const s of segments) {
    prompt += s.text + "\n";
    if (store.has(prompt)) read = prompt.length;
    if (s.mark) {
      lastMark = prompt.length;
      marked.push(prompt);
    }
  }
  for (const p of marked) store.add(p);
  const r = tok(read);
  const w = Math.max(0, tok(lastMark) - r);
  return { read: r, write: w, uncached: tok(prompt.length) - r - w, lastMark: tok(lastMark), total: tok(prompt.length) };
}

// ---- the fake OpenAI-compatible service: automatic prefix caching, per account -----------------
const openaiStore = new Map<string, Set<string>>();
function openaiCache(account: string, body: any): CacheFigures {
  const store = openaiStore.get(account) ?? new Set<string>();
  openaiStore.set(account, store);
  let prompt = (body.tools || []).map((t: unknown) => JSON.stringify(t)).join("\n") + "\n";
  let read = 0;
  for (const m of body.messages || []) {
    prompt += JSON.stringify(m) + "\n";
    if (store.has(prompt)) read = prompt.length;
    store.add(prompt);
  }
  const r = tok(read);
  return { read: r, write: 0, uncached: tok(prompt.length) - r, lastMark: tok(prompt.length), total: tok(prompt.length) };
}

type Seen = { kind: "claude"; account: string; body: any; figures: CacheFigures };
let seen: Seen[] = [];
// CACHE_PASS_DUMP=<file> writes every upstream body, to see what a failing case sent.
const dumpTo = process.env.CACHE_PASS_DUMP || "";
const record = (s: Seen) => {
  if (dumpTo) appendFileSync(dumpTo, JSON.stringify(s) + "\n");
  seen.push(s);
};
const offHost: string[] = [];

globalThis.fetch = (async (input: unknown, init: { headers?: any; body?: string } = {}) => {
  const url = String(input instanceof Request ? input.url : input);
  const headers = new Headers(init.headers || {});
  const body = JSON.parse(String(init.body || "{}"));
  if (url.startsWith("https://api.anthropic.com/") && /\/v1\/messages(\?|$)/.test(url)) {
    const account = headers.get("x-api-key") || "none";
    const figures = claudeCache(account, body);
    record({ kind: "claude", account, body, figures });
    const usage = {
      input_tokens: figures.uncached,
      cache_creation_input_tokens: figures.write,
      cache_read_input_tokens: figures.read,
      output_tokens: 2,
    };
    const message = {
      id: "msg_fake_1",
      type: "message",
      role: "assistant",
      model: body.model,
      content: [{ type: "text", text: "OK" }],
      stop_reason: "end_turn",
      stop_sequence: null,
      usage,
    };
    if (!body.stream) {
      return new Response(JSON.stringify(message), { headers: { "content-type": "application/json" } });
    }
    const ev = (type: string, data: object) =>
      `event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`;
    const sse =
      ev("message_start", { message: { ...message, content: [], stop_reason: null, usage: { ...usage, output_tokens: 1 } } }) +
      ev("content_block_start", { index: 0, content_block: { type: "text", text: "" } }) +
      ev("content_block_delta", { index: 0, delta: { type: "text_delta", text: "OK" } }) +
      ev("content_block_stop", { index: 0 }) +
      ev("message_delta", { delta: { stop_reason: "end_turn" }, usage: { output_tokens: 2 } }) +
      ev("message_stop", {});
    return new Response(sse, { headers: { "content-type": "text/event-stream" } });
  }
  offHost.push(url);
  return new Response("{}", { status: 404 });
}) as never;


const KEYS = ["sk-ant-api03-fake-alpha-0000", "sk-ant-api03-fake-beta-0000", "sk-ant-api03-fake-gamma-0000"];
for (const [i, key] of KEYS.entries()) {
  await createProviderConnection({ provider: "anthropic", authType: "apikey", name: `acct${i}`, apiKey: key, isActive: true });
}

const SYSTEM = "You are a coding agent. Work in the repository the user names.";
const tools = [
  { name: "Bash", description: "Run a command.", input_schema: { type: "object", properties: { command: { type: "string" } }, required: ["command"] } },
];
function build(conv: string, turns: number, stream: boolean) {
  const messages: any[] = [];
  for (let n = 1; n <= turns; n++) {
    const mark = n === turns ? { cache_control: { type: "ephemeral" } } : {};
    messages.push({ role: "user", content: [{ type: "text", text: `${conv}: step ${n}, change the file src/part${n}.ts`, ...mark }] });
    if (n < turns) messages.push({ role: "assistant", content: [{ type: "text", text: `Done with step ${n}.` }] });
  }
  return {
    model: "anthropic/claude-opus-5-5",
    max_tokens: 1024,
    stream,
    system: [
      // changes with every request on purpose, like Claude Code's own billing line
      { type: "text", text: `x-anthropic-billing-header: cc_version=2.1.330.f86; cch=${Math.random().toString(16).slice(2, 7)};` },
      { type: "text", text: SYSTEM, cache_control: { type: "ephemeral" } },
    ],
    tools,
    messages,
    metadata: { user_id: JSON.stringify({ device_id: "c".repeat(64), account_uuid: "", session_id: conv }) },
  };
}
async function send(body: any) {
  const req = new Request("http://localhost/v1/messages", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      authorization: `Bearer ${CLIENT_KEY}`,
      "anthropic-version": "2023-06-01",
      "user-agent": "claude-cli/2.1.330 (external, cli)",
    },
    body: JSON.stringify(body),
  });
  const res = await messagesPost(req, {});
  return { status: res.status, text: await res.text() };
}

for (const stream of [false, true]) {
  const convs = [`warm-a-${stream}`, `warm-b-${stream}`, `warm-c-${stream}`];
  const log = new Map<string, Seen[]>(convs.map((c) => [c, []]));
  let bad = "";
  for (let n = 1; n <= 8; n++) {
    for (const c of convs) {
      seen = [];
      const { status, text } = await send(build(c, n, stream));
      if (status !== 200 || seen.length !== 1) bad ||= `${c} turn ${n}: ${status} ${text.slice(0, 120)} (${seen.length} upstream calls)`;
      else log.get(c)!.push(seen[0]);
    }
  }
  const label = stream ? "stream" : "plain";
  check(`${label}: every turn answered with one upstream request`, bad === "", bad);
  const all = convs.every((c) => log.get(c)!.length === 8);
  if (!all) continue;
  for (const c of convs) {
    const runs = log.get(c)!;
    const accounts = new Set(runs.map((r) => r.account));
    check(`${label} / ${c}: all 8 turns on one account`, accounts.size === 1, [...accounts].map((a) => a.slice(-12)).join(","));
    const misses: string[] = [];
    for (let i = 1; i < runs.length; i++) {
      const want = runs[i - 1].figures.lastMark;
      if (runs[i].figures.read !== want) misses.push(`turn ${i + 1}: read ${runs[i].figures.read} of ${want}`);
    }
    check(`${label} / ${c}: each turn finds the whole earlier prompt again`, misses.length === 0, misses.slice(0, 3).join("; "));
    // same content in the same order: the tools, the cached system text and the history are identical
    const strip = (m: unknown) => JSON.stringify(m, (k, v) => (k === "cache_control" ? undefined : v));
    const stable = (b: any) => ({
      tools: strip(b.tools),
      system: strip((b.system || []).filter((x: any) => !/^x-anthropic-billing-header:/.test(String(x.text || "")))),
      messages: (b.messages || []).map(strip),
    });
    let drift = "";
    for (let i = 1; i < runs.length; i++) {
      const before = stable(runs[i - 1].body);
      const now = stable(runs[i].body);
      const prefixKept = before.messages.every((m: string, k: number) => now.messages[k] === m);
      if (before.tools !== now.tools || before.system !== now.system || !prefixKept) drift ||= `turn ${i + 1}`;
    }
    check(`${label} / ${c}: tools, system and history keep their content and order`, drift === "", drift);
  }
}

check("nothing was sent anywhere but the fake service", offHost.length === 0, offHost.join(","));
write(failed ? `\n${failed} FAILED` : "\nall passed");
process.exit(failed ? 1 : 0);
