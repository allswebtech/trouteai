// A Claude client on a Claude upstream, the wire both ways. In-process, fetch
// replaced by a fake Anthropic service; once with an API-key account, once with a subscription
// account. Everything here is synthetic. WIRE_DUMP=<file> writes every upstream request and
// every client answer as JSON lines, to compare two trees byte for byte.
import { POST as messagesPost } from "../../src/app/api/v1/messages/route.ts";
import { createProviderConnection, deleteProviderConnectionsByProvider, getProviderConnections } from "../../src/lib/db/providers.ts";
import { appendFileSync } from "node:fs";
import { gunzipSync } from "node:zlib";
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
const info = (line: string) => write(`INFO  ${line}`);
const dumpTo = process.env.WIRE_DUMP || "";
// WIRE_PARTS=B,C runs only those parts (all by default).
const parts = (process.env.WIRE_PARTS || "").split(",").filter(Boolean);
const part = (name: string) => parts.length === 0 || parts.includes(name);
const dump = (o: unknown) => {
  if (dumpTo) appendFileSync(dumpTo, JSON.stringify(o) + "\n");
};

// ---- the fake service ---------------------------------------------------------------------------
type Sent = { url: string; headers: Record<string, string>; raw: string; body: any };
let sent: Sent[] = [];
type Reply = { status: number; headers: Record<string, string>; body: string };
let nextReplies: Reply[] = [];
const ev = (type: string, data: object) => `event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`;

// Its usage stays within what a request of this size can have (the gateway estimates a provider
// input count above twice the body's bytes plus 8192).
export const RICH_STREAM =
  ev("message_start", {
    message: {
      id: "msg_fake_rich",
      type: "message",
      role: "assistant",
      model: "claude-opus-5-5",
      content: [],
      stop_reason: null,
      stop_sequence: null,
      stop_details: null,
      container: null,
      context_management: null,
      usage: {
        input_tokens: 12,
        cache_creation_input_tokens: 300,
        cache_read_input_tokens: 6000,
        cache_creation: { ephemeral_5m_input_tokens: 100, ephemeral_1h_input_tokens: 200 },
        output_tokens: 1,
        service_tier: "standard",
        inference_geo: "global",
        server_tool_use: { web_search_requests: 0 },
      },
    },
  }) +
  ev("ping", {}) +
  ev("content_block_start", { index: 0, content_block: { type: "thinking", thinking: "", signature: "" } }) +
  ev("content_block_delta", { index: 0, delta: { type: "thinking_delta", thinking: "Let me look." } }) +
  ev("content_block_delta", { index: 0, delta: { type: "signature_delta", signature: "c2lnLW9uZS0x" } }) +
  ev("content_block_stop", { index: 0 }) +
  ev("content_block_start", { index: 1, content_block: { type: "redacted_thinking", data: "cmVkYWN0ZWQtMQ==" } }) +
  ev("content_block_stop", { index: 1 }) +
  ev("content_block_start", { index: 2, content_block: { type: "server_tool_use", id: "srvtoolu_1", name: "web_search", input: {} } }) +
  ev("content_block_delta", { index: 2, delta: { type: "input_json_delta", partial_json: "{\"query\": \"x\"}" } }) +
  ev("content_block_stop", { index: 2 }) +
  ev("content_block_start", {
    index: 3,
    content_block: {
      type: "web_search_tool_result",
      tool_use_id: "srvtoolu_1",
      content: [{ type: "web_search_result", url: "https://example.com/", title: "Ex", encrypted_content: "ZW5j", page_age: null }],
    },
  }) +
  ev("content_block_stop", { index: 3 }) +
  ev("content_block_start", { index: 4, content_block: { type: "text", text: "", citations: [] } }) +
  ev("content_block_delta", { index: 4, delta: { type: "text_delta", text: "Found it" } }) +
  ev("content_block_delta", {
    index: 4,
    delta: {
      type: "citations_delta",
      citation: { type: "web_search_result_location", url: "https://example.com/", title: "Ex", encrypted_index: "aWR4", cited_text: "x" },
    },
  }) +
  ev("content_block_stop", { index: 4 }) +
  ev("content_block_start", { index: 5, content_block: { type: "tool_use", id: "toolu_r1", name: "Read", input: {}, caller: { type: "direct" } } }) +
  ev("content_block_delta", { index: 5, delta: { type: "input_json_delta", partial_json: "" } }) +
  ev("content_block_delta", { index: 5, delta: { type: "input_json_delta", partial_json: "{\"file_path\": \"a.ts\"}" } }) +
  ev("content_block_stop", { index: 5 }) +
  ev("future_event_kind", { note: "an event type the gateway does not know" }) +
  ev("message_delta", {
    delta: { stop_reason: "tool_use", stop_sequence: null, stop_details: null, container: null },
    usage: {
      input_tokens: 12,
      cache_creation_input_tokens: 300,
      cache_read_input_tokens: 6000,
      output_tokens: 77,
      server_tool_use: { web_search_requests: 1 },
      iterations: null,
    },
    context_management: { applied_edits: [] },
  }) +
  ev("message_stop", {});

export const RICH_MESSAGE = {
  id: "msg_fake_rich",
  type: "message",
  role: "assistant",
  model: "claude-opus-5-5",
  content: [
    { type: "thinking", thinking: "Let me look.", signature: "c2lnLW9uZS0x" },
    { type: "redacted_thinking", data: "cmVkYWN0ZWQtMQ==" },
    { type: "server_tool_use", id: "srvtoolu_1", name: "web_search", input: { query: "x" } },
    {
      type: "web_search_tool_result",
      tool_use_id: "srvtoolu_1",
      content: [{ type: "web_search_result", url: "https://example.com/", title: "Ex", encrypted_content: "ZW5j", page_age: null }],
    },
    {
      type: "text",
      text: "Found it",
      citations: [{ type: "web_search_result_location", url: "https://example.com/", title: "Ex", encrypted_index: "aWR4", cited_text: "x" }],
    },
    { type: "tool_use", id: "toolu_r1", name: "Read", input: { file_path: "a.ts" }, caller: { type: "direct" } },
  ],
  stop_reason: "tool_use",
  stop_sequence: null,
  stop_details: null,
  container: null,
  context_management: { applied_edits: [] },
  usage: {
    input_tokens: 12,
    cache_creation_input_tokens: 300,
    cache_read_input_tokens: 6000,
    cache_creation: { ephemeral_5m_input_tokens: 100, ephemeral_1h_input_tokens: 200 },
    output_tokens: 77,
    service_tier: "standard",
    inference_geo: "global",
    server_tool_use: { web_search_requests: 1 },
  },
};

const UPSTREAM_SUCCESS_HEADERS: Record<string, string> = {
  "request-id": "req_fake_0001",
  "anthropic-organization-id": "00000000-0000-4000-8000-00000000beef",
  "anthropic-ratelimit-unified-status": "allowed",
  "anthropic-ratelimit-unified-5h-status": "allowed",
  "anthropic-ratelimit-unified-5h-reset": "1893456000",
  "anthropic-ratelimit-unified-5h-utilization": "0.42",
  "anthropic-ratelimit-unified-7d-status": "allowed",
  "anthropic-ratelimit-unified-7d-utilization": "0.10",
  "anthropic-ratelimit-unified-representative-claim": "five_hour",
  "anthropic-ratelimit-unified-fallback-percentage": "0.5",
  "anthropic-ratelimit-unified-reset": "1893456000",
  "anthropic-ratelimit-input-tokens-remaining": "100000",
};

globalThis.fetch = (async (input: unknown, init: { headers?: any; body?: string | Uint8Array } = {}) => {
  const url = String(input instanceof Request ? input.url : input);
  if (!url.startsWith("https://api.anthropic.com/") || !/\/v1\/messages/.test(url)) {
    return new Response("{}", { status: 404 });
  }
  const headers: Record<string, string> = {};
  new Headers(init.headers || {}).forEach((v, k) => (headers[k] = v));
  // A large body reaches the service gzipped, as Claude Code sends it; the service reads it
  // decoded, so the comparison is on the decoded bytes.
  const raw =
    headers["content-encoding"] === "gzip"
      ? gunzipSync(init.body as Uint8Array).toString("utf8")
      : String(init.body || "{}");
  const body = JSON.parse(raw);
  sent.push({ url, headers, raw, body });
  const r = nextReplies.shift();
  if (r) return new Response(r.body, { status: r.status, headers: r.headers });
  if (!body.stream) {
    return new Response(JSON.stringify({ ...RICH_MESSAGE, model: body.model }), {
      headers: { "content-type": "application/json", ...UPSTREAM_SUCCESS_HEADERS },
    });
  }
  return new Response(RICH_STREAM, { headers: { "content-type": "text/event-stream", ...UPSTREAM_SUCCESS_HEADERS } });
}) as never;

// ---- accounts -------------------------------------------------------------------------------------
const API_KEY = "sk-ant-api03-fake-key-0000";
const OAUTH_TOKEN = "sk-ant-oat01-fake-token-0000";
async function freshAccounts() {
  await deleteProviderConnectionsByProvider("anthropic");
  await deleteProviderConnectionsByProvider("claude");
  await createProviderConnection({ provider: "anthropic", authType: "apikey", name: "api-key", apiKey: API_KEY, isActive: true });
  await createProviderConnection({
    provider: "claude",
    authType: "oauth",
    name: "subscription",
    email: "subscriber@example.invalid",
    accessToken: OAUTH_TOKEN,
    refreshToken: "sk-ant-ort01-fake-refresh-0000",
    expiresAt: new Date(Date.now() + 86_400_000).toISOString(),
    providerSpecificData: { cliUserID: "d".repeat(64), accountUUID: "00000000-0000-4000-8000-0000000000aa" },
    isActive: true,
  });
}
await freshAccounts();

const SESSION = "11111111-1111-4111-8111-111111111111";
const BETAS = [
  "claude-code-20250219",
  "interleaved-thinking-2025-05-14",
  "context-management-2025-06-27",
  "prompt-caching-scope-2026-01-05",
  "advanced-tool-use-2025-11-20",
  "effort-2025-11-24",
  "context-1m-2025-08-07",
  "web-search-2025-03-05",
  "code-execution-2025-08-25",
  "mcp-client-2025-11-20",
  "extended-cache-ttl-2025-04-11",
].join(",");
const clientHeaders = (): Record<string, string> => ({
  accept: "application/json",
  "content-type": "application/json",
  "user-agent": "claude-cli/2.1.333 (external, cli)",
  "x-app": "cli",
  "anthropic-version": "2023-06-01",
  "anthropic-beta": BETAS,
  "x-claude-code-session-id": SESSION,
  "x-stainless-retry-count": "0",
  authorization: `Bearer ${CLIENT_KEY}`,
});

async function send(body: object, headers = clientHeaders(), rawText?: string) {
  sent = [];
  const request = new Request("http://localhost/v1/messages", {
    method: "POST",
    headers,
    body: rawText ?? JSON.stringify(body),
  });
  const res = await messagesPost(request, {});
  const text = await res.text();
  const h: Record<string, string> = {};
  res.headers.forEach((v, k) => (h[k] = v));
  return { status: res.status, headers: h, text, upstream: sent };
}

// order-sensitive comparison, path by path
function strictDiff(a: unknown, b: unknown, path = "", out: string[] = []): string[] {
  if (JSON.stringify(a) === JSON.stringify(b)) return out;
  const isObj = (v: unknown) => v !== null && typeof v === "object";
  if (Array.isArray(a) && Array.isArray(b)) {
    for (let i = 0; i < Math.max(a.length, b.length); i++) strictDiff(a[i], b[i], `${path}[${i}]`, out);
    return out;
  }
  if (isObj(a) && isObj(b) && !Array.isArray(a) && !Array.isArray(b)) {
    const ka = Object.keys(a as object);
    const kb = Object.keys(b as object);
    const before = out.length;
    for (const k of [...new Set([...ka, ...kb])]) strictDiff((a as any)[k], (b as any)[k], path ? `${path}.${k}` : k, out);
    if (out.length === before) out.push(`order ${path}: [${ka.join(",")}] -> [${kb.join(",")}]`);
    return out;
  }
  const s = (v: unknown) => {
    const t = JSON.stringify(v) ?? "undefined";
    return t.length > 140 ? t.slice(0, 137) + "..." : t;
  };
  if (a === undefined) out.push(`+ ${path}: ${s(b)}`);
  else if (b === undefined) out.push(`- ${path}`);
  else out.push(`~ ${path}: ${s(a)} -> ${s(b)}`);
  return out;
}

const ACCOUNTS = [
  { kind: "api-key", prefix: "anthropic/" },
  { kind: "subscription", prefix: "claude/" },
] as const;

// ---- A. every request field and block type ---------------------------------------------------------
const PDF = Buffer.from("%PDF-1.4 fake").toString("base64");
const PNG = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";
const sink = (model: string) => ({
  model,
  max_tokens: 32000,
  system: [
    { type: "text", text: "x-anthropic-billing-header: cc_version=2.1.333.abc; cc_entrypoint=cli;" },
    { type: "text", text: "You are Claude Code, Anthropic's official CLI for Claude.", cache_control: { type: "ephemeral" } },
    { type: "text", text: "Long rules.", cache_control: { type: "ephemeral", ttl: "1h" } },
  ],
  tools: [
    { name: "Read", description: "Reads.", input_schema: { type: "object", required: ["file_path"], properties: { file_path: { type: "string" } } } },
    { name: "Agent", description: "Starts.", input_schema: { properties: { prompt: { type: "string" } }, type: "object" }, defer_loading: true, cache_control: { type: "ephemeral", ttl: "1h" } },
    { type: "web_search_20250305", name: "web_search", max_uses: 5 },
    { type: "web_fetch_20250910", name: "web_fetch", max_uses: 3 },
    { type: "code_execution_20250825", name: "code_execution" },
    { type: "tool_search_tool_regex_20251119", name: "tool_search_tool_regex" },
    { type: "mcp_toolset", mcp_server_name: "srv" },
  ],
  tool_choice: { type: "auto", disable_parallel_tool_use: false },
  mcp_servers: [{ type: "url", url: "https://mcp.example.com/sse", name: "srv" }],
  container: "container_fake_1",
  context_management: { edits: [{ type: "clear_thinking_20251015", keep: "all" }, { type: "clear_tool_uses_20250919", trigger: { type: "input_tokens", value: 100000 } }] },
  metadata: { user_id: JSON.stringify({ device_id: "c".repeat(64), account_uuid: "", session_id: SESSION }) },
  service_tier: "auto",
  stop_sequences: ["\n\nHuman:"],
  thinking: { type: "adaptive", display: "summarized" },
  output_config: { effort: "high" },
  stream: true,
  messages: [
    {
      role: "user",
      content: [
        { type: "text", text: "Look at these." },
        { type: "image", source: { type: "base64", media_type: "image/png", data: PNG } },
        { type: "image", source: { type: "url", url: "https://example.com/a.png" } },
        { type: "document", source: { type: "base64", media_type: "application/pdf", data: PDF }, title: "Spec", context: "ctx", citations: { enabled: true } },
        { type: "document", source: { type: "text", media_type: "text/plain", data: "plain doc" } },
        { type: "document", source: { type: "content", content: [{ type: "text", text: "chunk" }] } },
        { type: "document", source: { type: "url", url: "https://example.com/a.pdf" } },
        { type: "search_result", source: "https://example.com/", title: "R", content: [{ type: "text", text: "res" }], citations: { enabled: true } },
      ],
    },
    {
      role: "assistant",
      content: [
        { type: "thinking", thinking: "Plan.", signature: "c2lnLW9uZS0x" },
        { type: "redacted_thinking", data: "cmVkYWN0ZWQtMQ==" },
        { type: "server_tool_use", id: "srvtoolu_1", name: "web_search", input: { query: "x" } },
        { type: "web_search_tool_result", tool_use_id: "srvtoolu_1", content: [{ type: "web_search_result", url: "https://example.com/", title: "Ex", encrypted_content: "ZW5j", page_age: null }] },
        { type: "server_tool_use", id: "srvtoolu_2", name: "code_execution", input: { code: "print(1)" } },
        { type: "code_execution_tool_result", tool_use_id: "srvtoolu_2", content: { type: "code_execution_result", stdout: "1\n", stderr: "", return_code: 0, content: [] } },
        { type: "mcp_tool_use", id: "mcptoolu_1", name: "lookup", server_name: "srv", input: { q: 1 } },
        { type: "mcp_tool_result", tool_use_id: "mcptoolu_1", is_error: false, content: [{ type: "text", text: "found" }] },
        { type: "text", text: "Found it", citations: [{ type: "web_search_result_location", url: "https://example.com/", title: "Ex", encrypted_index: "aWR4", cited_text: "x" }] },
        { type: "tool_use", id: "toolu_1", name: "Read", input: { file_path: "a.ts", z: 1.5, a: [1, 2] } },
        { type: "tool_use", id: "toolu_2", name: "Read", input: { file_path: "b.ts" } },
      ],
    },
    {
      role: "user",
      content: [
        { type: "tool_result", tool_use_id: "toolu_1", content: [{ type: "text", text: "file a" }, { type: "image", source: { type: "base64", media_type: "image/png", data: PNG } }] },
        { type: "tool_result", tool_use_id: "toolu_2", is_error: true, content: "not found", cache_control: { type: "ephemeral" } },
        { type: "text", text: "<system-reminder>r</system-reminder>" },
        { type: "container_upload", file_id: "file_fake_1" },
        { type: "future_block_kind", note: "a block type the gateway does not know" },
      ],
    },
  ],
});

if (part("A")) for (const account of ACCOUNTS) {
  const body = sink(account.prefix + "claude-opus-5-5");
  const r = await send(body);
  dump({ part: "A", account: account.kind, status: r.status, upstream: r.upstream.map((u) => ({ url: u.url, raw: u.raw })), client: r.text });
  if (r.upstream.length !== 1) {
    check(`A ${account.kind}: the kitchen-sink request reaches the service`, false, `${r.status} ${r.upstream.length} ${r.text.slice(0, 300)}`);
    continue;
  }
  const up = r.upstream[0].body;
  const diff = strictDiff({ ...body, model: body.model.replace(account.prefix, "") }, up);
  for (const d of diff) info(`A ${account.kind}: ${d}`);
  info(`A ${account.kind}: upstream anthropic-beta = ${r.upstream[0].headers["anthropic-beta"]}`);
  const lost = BETAS.split(",").filter((b) => !(r.upstream[0].headers["anthropic-beta"] || "").split(",").includes(b));
  info(`A ${account.kind}: client betas not sent upstream = ${lost.join(",") || "none"}`);
  for (const h of Object.keys(r.upstream[0].headers)) if (/authorization|api-key/i.test(h)) info(`A ${account.kind}: auth header ${h} = ${r.upstream[0].headers[h].includes(CLIENT_KEY) ? "CLIENT KEY" : "account"}`);
  check(`A ${account.kind}: the client's own gateway key is never sent upstream`, !JSON.stringify(r.upstream[0].headers).includes(CLIENT_KEY));
  // the messages, system and tools the client sent, in their order (cache prefix)
  for (const k of ["messages"] as const) {
    const a = JSON.stringify((body as any)[k]);
    const b = JSON.stringify(up[k]);
    check(`A ${account.kind}: ${k} reach the service byte for byte`, a === b, a === b ? "" : strictDiff((body as any)[k], up[k], k).slice(0, 6).join(" | "));
  }
}

// the subscription with a client that is not Claude Code: every user block passes too
if (part("A")) {
  const body = sink("claude/claude-opus-5-5");
  const other = { ...clientHeaders(), "user-agent": "some-agent/1.0" } as Record<string, string>;
  delete other["x-app"];
  const r = await send(body, other);
  const up = r.upstream[0]?.body;
  const userBlocks = (m: any[]) => JSON.stringify(m.filter((x) => x.role === "user"));
  check(
    "A subscription, another client: every user block reaches the service unchanged",
    !!up && userBlocks(body.messages) === userBlocks(up.messages),
    up ? strictDiff(body.messages, up.messages, "messages").slice(0, 6).join(" | ") : `${r.status} ${r.text.slice(0, 200)}`
  );
}

// ---- B. answers: streamed and not, compared with what the service sent --------------------------
// SSE frames without their comment lines (the gateway's own `: x-trouteai-...` lines can share
// a frame with the next event).
const events = (text: string) =>
  text
    .split(/\n\n/)
    .map((f) =>
      f
        .split("\n")
        .filter((l) => !l.startsWith(":"))
        .join("\n")
        .trim()
    )
    .filter(Boolean);
const plain = (model: string, stream: boolean) => ({
  model,
  max_tokens: 1024,
  stream,
  messages: [{ role: "user", content: "hi" }],
});
if (part("B")) for (const account of ACCOUNTS) {
  for (const accept of ["application/json", "text/event-stream"]) {
    const h = { ...clientHeaders(), accept };
    const r = await send(plain(account.prefix + "claude-opus-5-5", true), h);
    dump({ part: "B-stream", account: account.kind, accept, status: r.status, headers: r.headers, client: r.text });
    const known = (e: string) => !/^event: (ping|future_event_kind)\b/.test(e);
    const echo = (e: string) => e.replace(`"model":"${account.prefix}claude-opus-5-5"`, '"model":"claude-opus-5-5"');
    const want = events(RICH_STREAM);
    const rawGot = events(r.text);
    info(`B ${account.kind} accept=${accept}: message_start model echoed as the client's id: ${rawGot.some((e) => e.includes(`"model":"${account.prefix}claude-opus-5-5"`))}; unknown event reached the client as: ${JSON.stringify(rawGot.find((e) => e.includes("future_event_kind")) ?? "(dropped)")}`);
    const got = rawGot.filter(known).map(echo);
    const wantNoPing = want.filter(known);
    const same = JSON.stringify(got) === JSON.stringify(wantNoPing);
    let firstDiff = "";
    if (!same) {
      for (let i = 0; i < Math.max(got.length, wantNoPing.length); i++) {
        if (got[i] !== wantNoPing[i]) {
          firstDiff = `#${i} upstream=${(wantNoPing[i] || "").replace(/\n/g, "\\n").slice(0, 300)} || client=${(got[i] || "").replace(/\n/g, "\\n").slice(0, 300)}`;
          break;
        }
      }
    }
    check(`B ${account.kind} accept=${accept}: streamed events reach the client byte for byte (pings, the model echo and an unknown event type aside)`, same, firstDiff);
    const unknownWant = want.find((e) => e.startsWith("event: future_event_kind"));
    const unknownGot = rawGot.find((e) => e.startsWith("event: future_event_kind"));
    check(`B ${account.kind} accept=${accept}: an event of a type the gateway does not know passes with its data, byte for byte`, unknownGot === unknownWant, JSON.stringify(unknownGot ?? "(dropped)"));
    if (!same) {
      // field-level: parse both and diff
      const pj = (e: string) => {
        const d = e.split("\n").find((l) => l.startsWith("data: "));
        try {
          return d ? JSON.parse(d.slice(6)) : e;
        } catch {
          return e;
        }
      };
      const dd = strictDiff(wantNoPing.map(pj), got.map(pj), "events");
      for (const d of dd.slice(0, 30)) info(`B ${account.kind} accept=${accept}: ${d}`);
    }
    for (const k of Object.keys(UPSTREAM_SUCCESS_HEADERS)) {
      info(`B ${account.kind} accept=${accept}: header ${k}: upstream=${UPSTREAM_SUCCESS_HEADERS[k]} client=${r.headers[k] ?? "(absent)"}`);
    }
  }
  const r = await send(plain(account.prefix + "claude-opus-5-5", false));
  dump({ part: "B-json", account: account.kind, status: r.status, headers: r.headers, client: r.text });
  let got: any = null;
  try {
    got = JSON.parse(r.text);
  } catch {}
  const want = { ...RICH_MESSAGE, model: account.prefix + "claude-opus-5-5" };
  const dd = strictDiff(want, got);
  check(`B ${account.kind}: the non-streamed Message reaches the client unchanged (its usage with cache_creation, server_tool_use, service_tier, inference_geo)`, dd.length === 0, dd.slice(0, 8).join(" | "));
  for (const d of dd) info(`B ${account.kind} json: ${d}`);
  for (const k of ["request-id", "anthropic-ratelimit-unified-5h-utilization", "anthropic-ratelimit-unified-status"]) {
    info(`B ${account.kind} json: header ${k}: client=${r.headers[k] ?? "(absent)"}`);
  }
}

// ---- D. model ids ----------------------------------------------------------------------------------
if (part("D")) for (const account of ACCOUNTS) {
  for (const id of ["claude-opus-5-5", "claude-fable-5", "claude-sonnet-5", "claude-haiku-5-5", "claude-opus-4-8", "claude-opus-6-0-unknown", "claude-opus-5-5[1m]"]) {
    const r = await send(plain(account.prefix + id, false));
    info(`D ${account.kind} ${id}: status=${r.status} upstream model=${r.upstream[0]?.body?.model ?? "(none sent)"} ${r.status !== 200 ? r.text.slice(0, 160) : ""}`);
  }
}

if (part("D")) for (const id of ["claude-opus-5-5", "claude-haiku-5-5"]) {
  const r = await send(plain(id, false));
  info(`D bare ${id} (both accounts present): status=${r.status} upstream=${r.upstream.map((u) => (u.headers["x-api-key"] ? "api-key" : "subscription") + ":" + u.body.model).join(",") || "(none)"} ${r.status !== 200 ? r.text.slice(0, 200) : ""}`);
}

// ---- G. small truths: the output limit and the MCP connector beta ---------------------------------
if (part("G")) {
  const limits: Array<[string, string, number, number]> = [
    ["api-key", "anthropic/claude-opus-5-5", 128000, 128000],
    ["api-key", "anthropic/claude-opus-6-0-unknown", 200000, 200000],
    ["subscription", "claude/claude-opus-5-5", 128000, 128000],
  ];
  for (const [kind, model, asked, want] of limits) {
    const r = await send({ ...plain(model, false), max_tokens: asked });
    const got = r.upstream[0]?.body?.max_tokens;
    check(`G ${kind} ${model} max_tokens ${asked}: reaches the service as ${want} (the catalog's limit for the model, or none)`, got === want, `got ${got}`);
  }
  for (const account of ACCOUNTS) {
    const withServers = { ...plain(account.prefix + "claude-opus-5-5", false), mcp_servers: [{ type: "url", url: "https://mcp.example.com/sse", name: "srv" }] };
    const r = await send(withServers);
    const beta = (r.upstream[0]?.headers["anthropic-beta"] || "").split(",");
    check(`G ${account.kind}: a request with mcp_servers sends the client's mcp-client beta`, beta.includes("mcp-client-2025-11-20"), beta.join(","));
    const r2 = await send(plain(account.prefix + "claude-opus-5-5", false));
    const beta2 = (r2.upstream[0]?.headers["anthropic-beta"] || "").split(",");
    check(`G ${account.kind}: a request without mcp_servers does not`, !beta2.includes("mcp-client-2025-11-20"), beta2.join(","));
  }
}

// ---- H. an error event in the middle of a stream is the last event ----------------------------------
if (part("H")) {
  const head =
    ev("message_start", { message: { id: "msg_fake_h", type: "message", role: "assistant", model: "claude-opus-5-5", content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 5, output_tokens: 1 } } }) +
    ev("content_block_start", { index: 0, content_block: { type: "text", text: "" } }) +
    ev("content_block_delta", { index: 0, delta: { type: "text_delta", text: "Half an answer" } });
  const upstreamError = ev("error", { error: { type: "overloaded_error", message: "Overloaded" } });
  for (const account of ACCOUNTS) {
    await freshAccounts();
    nextReplies = [{ status: 200, headers: { "content-type": "text/event-stream" }, body: head + upstreamError }];
    const r = await send(plain(account.prefix + "claude-opus-5-5", true));
    nextReplies = [];
    const got = events(r.text);
    const errAt = got.findIndex((e) => e.startsWith("event: error"));
    check(
      `H ${account.kind}: the upstream's error event reaches the client as sent and nothing follows it`,
      errAt >= 0 && got[errAt] === upstreamError.trim() && errAt === got.length - 1 && got.filter((e) => e.startsWith("event: error")).length === 1,
      JSON.stringify(got.slice(Math.max(0, errAt)).map((e) => e.split("\n")[0]))
    );
    await freshAccounts();
    nextReplies = [{ status: 200, headers: { "content-type": "text/event-stream" }, body: head }];
    const cut = await send(plain(account.prefix + "claude-opus-5-5", true));
    nextReplies = [];
    const got2 = events(cut.text);
    info(`H ${account.kind} cut: status ${cut.status}; the client got: ${JSON.stringify(cut.text.slice(-600))}`);
    const errAt2 = got2.findIndex((e) => e.startsWith("event: error"));
    check(
      `H ${account.kind}: a stream cut without its end gets one error event from the gateway, and nothing after it`,
      errAt2 >= 0 && errAt2 === got2.length - 1,
      JSON.stringify(got2.slice(Math.max(0, errAt2 - 1)).map((e) => e.split("\n")[0]))
    );
  }
}

// ---- E. a raw body whose bytes a re-serialiser would change ----------------------------------------
if (part("E")) for (const account of ACCOUNTS) {
  const raw =
    `{"model":"${account.prefix}claude-opus-5-5","max_tokens":1024,"stream":false,` +
    `"system":[{"type":"text","text":"caf\\u00e9 \\/ 1.0","cache_control":{"type":"ephemeral"}}],` +
    `"tools":[{"name":"T","description":"d","input_schema":{"type":"object","properties":{"n":{"type":"number","default":1.0,"maximum":1e3}}}}],` +
    `"messages":[{"role":"user","content":[{"type":"text","text":"x  \\n"}]}]}`;
  const r = await send({}, clientHeaders(), raw);
  info(`E ${account.kind}: upstream raw = ${r.upstream[0]?.raw?.slice(0, 400)}`);
}

// ---- F. one Claude Code conversation, turn by turn: the prompt prefix stays byte for byte ---------
const noMarks = (v: unknown): unknown => {
  if (Array.isArray(v)) return v.map(noMarks);
  if (v && typeof v === "object") {
    const o: Record<string, unknown> = {};
    for (const [k, x] of Object.entries(v as object)) if (k !== "cache_control") o[k] = noMarks(x);
    return o;
  }
  return v;
};
const convTools = [
  { name: "Bash", description: "Executes a given bash command; mention cursor and copilot here.", input_schema: { type: "object", properties: { command: { type: "string" }, timeout: { type: "number" } }, required: ["command"] } },
  { name: "Read", description: "Reads a file.", input_schema: { type: "object", properties: { file_path: { type: "string" }, offset: { type: "integer" } }, required: ["file_path"] } },
  { name: "Edit", description: "Edits a file.", input_schema: { $schema: "http://json-schema.org/draft-07/schema#", additionalProperties: false, type: "object", properties: { file_path: { type: "string" }, old_string: { type: "string" }, new_string: { type: "string" } }, required: ["file_path", "old_string", "new_string"] } },
];
function convTurn(model: string, steps: number) {
  const messages: any[] = [
    { role: "user", content: [{ type: "text", text: "<system-reminder>ctx</system-reminder>" }, { type: "text", text: "The patch was declined. Fix the cursor bug in src/editor.ts" }] },
  ];
  for (let n = 1; n <= steps; n++) {
    messages.push({
      role: "assistant",
      content: [
        { type: "thinking", thinking: `Step ${n}.`, signature: `c2lnLXN0ZXAt${n}` },
        ...(n % 2 ? [{ type: "text", text: `Looking at the cursor code, step ${n}.` }] : []),
        { type: "tool_use", id: `toolu_s${n}`, name: n % 2 ? "Read" : "Bash", input: n % 2 ? { file_path: "src/editor.ts" } : { command: "npm test", timeout: 120000 } },
      ],
    });
    messages.push({ role: "user", content: [{ type: "tool_result", tool_use_id: `toolu_s${n}`, content: `output ${n}: cursor at 1.0e3` }] });
  }
  // Claude Code: the moving mark on the newest user turn's last block
  const last = messages[messages.length - 1].content;
  last[last.length - 1] = { ...last[last.length - 1], cache_control: { type: "ephemeral" } };
  return {
    model,
    max_tokens: 64000,
    stream: true,
    system: [
      { type: "text", text: "x-anthropic-billing-header: cc_version=2.1.333.abc; cc_entrypoint=cli;" },
      { type: "text", text: "You are Claude Code, Anthropic's official CLI for Claude.", cache_control: { type: "ephemeral" } },
      { type: "text", text: "Rules about the cursor and continue.dev.", cache_control: { type: "ephemeral" } },
    ],
    tools: convTools,
    messages,
    metadata: { user_id: JSON.stringify({ device_id: "c".repeat(64), account_uuid: "", session_id: SESSION }) },
    thinking: { type: "adaptive" },
    context_management: { edits: [{ type: "clear_thinking_20251015", keep: "all" }] },
    output_config: { effort: "high" },
  };
}
if (part("F")) for (const account of ACCOUNTS) {
  let prev: any = null;
  let prevClient: any = null;
  const problems: string[] = [];
  for (let steps = 0; steps <= 6; steps++) {
    const body = convTurn(account.prefix + "claude-opus-5-5", steps);
    const r = await send(body);
    dump({ part: "F", account: account.kind, steps, upstream: r.upstream.map((u) => ({ url: u.url, raw: u.raw })) });
    const up = r.upstream[0]?.body;
    if (!up) {
      problems.push(`turn ${steps}: no upstream request (${r.status} ${r.text.slice(0, 200)})`);
      continue;
    }
    // what the client sent that the service must see unchanged (marks aside)
    const clientMsgs = JSON.stringify(noMarks(body.messages));
    const upMsgs = JSON.stringify(noMarks(up.messages));
    if (clientMsgs !== upMsgs) problems.push(`turn ${steps}: messages differ from the client's: ${strictDiff(noMarks(body.messages), noMarks(up.messages), "messages").slice(0, 4).join(" | ")}`);
    if (prev) {
      const sysA = JSON.stringify(noMarks(prev.system.filter((b: any) => !/^x-anthropic-billing-header:/.test(b.text))));
      const sysB = JSON.stringify(noMarks(up.system.filter((b: any) => !/^x-anthropic-billing-header:/.test(b.text))));
      if (JSON.stringify(noMarks(prev.tools)) !== JSON.stringify(noMarks(up.tools))) problems.push(`turn ${steps}: tools changed between turns`);
      if (sysA !== sysB) problems.push(`turn ${steps}: system changed between turns`);
      const a = (noMarks(prev.messages) as unknown[]).map((m) => JSON.stringify(m));
      const b = (noMarks(up.messages) as unknown[]).slice(0, a.length).map((m) => JSON.stringify(m));
      for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) problems.push(`turn ${steps}: earlier message ${i} changed: ${strictDiff(JSON.parse(a[i]), JSON.parse(b[i] ?? "null"), `messages[${i}]`).slice(0, 3).join(" | ")}`);
      // markers: where are they, client vs upstream
    }
    const marks = (b: any) => {
      const out: string[] = [];
      (b.tools || []).forEach((t: any, i: number) => t.cache_control && out.push(`tools[${i}]${t.cache_control.ttl ? ":" + t.cache_control.ttl : ""}`));
      (b.system || []).forEach((t: any, i: number) => t.cache_control && out.push(`system[${i}]${t.cache_control.ttl ? ":" + t.cache_control.ttl : ""}`));
      (b.messages || []).forEach((m: any, i: number) => Array.isArray(m.content) && m.content.forEach((c: any, j: number) => c.cache_control && out.push(`m[${i}][${j}]${c.cache_control.ttl ? ":" + c.cache_control.ttl : ""}`)));
      return out.join(",");
    };
    info(`F ${account.kind} turn ${steps}: marks client=${marks(body)} upstream=${marks(up)}; system texts=${JSON.stringify(up.system.map((s: any) => String(s.text).slice(0, 40)))}`);
    prev = up;
    prevClient = body;
  }
  for (const p of problems) info(`F ${account.kind}: ${p}`);
  const drift = problems.filter((p) => !/messages differ from the client's/.test(p));
  const changed = problems.filter((p) => /messages differ from the client's/.test(p));
  check(`F ${account.kind}: seven turns of one conversation keep the earlier prompt byte for byte`, drift.length === 0, drift.slice(0, 3).join(" || "));
  check(`F ${account.kind}: the conversation reaches the service as the client wrote it (README: "gets your messages as your client wrote them")`, changed.length === 0, changed.slice(-1).join(""));
}

// ---- I. the answer headers: what a client needs passes, the account's identifiers do not ----------
if (part("I")) {
  const t = String(Math.floor(Date.now() / 1000) + 3600);
  const FULL: Record<string, string> = {
    "request-id": "req_011CVxFakeFakeFakeFakeFake",
    "anthropic-organization-id": "6f1c2b3a-0000-4000-8000-00000000beef",
    "anthropic-workspace-id": "wrkspc_01FakeFakeFakeFakeFake",
    "anthropic-ratelimit-unified-status": "allowed",
    "anthropic-ratelimit-unified-reset": t,
    "anthropic-ratelimit-unified-fallback-percentage": "0.5",
    "anthropic-ratelimit-unified-representative-claim": "five_hour",
    "anthropic-ratelimit-unified-overage-status": "rejected",
    "anthropic-ratelimit-unified-overage-disabled-reason": "org_level_disabled",
    "anthropic-ratelimit-unified-5h-status": "allowed",
    "anthropic-ratelimit-unified-5h-reset": t,
    "anthropic-ratelimit-unified-5h-utilization": "0.42",
    "anthropic-ratelimit-unified-7d-status": "allowed",
    "anthropic-ratelimit-unified-7d-reset": t,
    "anthropic-ratelimit-unified-7d-utilization": "0.10",
    "cf-ray": "8f00000000000000-FRA",
    server: "cloudflare",
    via: "1.1 google",
  };
  const errBody = JSON.stringify({ type: "error", error: { type: "invalid_request_error", message: "fake 400" }, request_id: FULL["request-id"] });
  const kinds = [
    { name: "streamed", stream: true, reply: { status: 200, headers: { "content-type": "text/event-stream", ...FULL }, body: RICH_STREAM } },
    { name: "not streamed", stream: false, reply: { status: 200, headers: { "content-type": "application/json", ...FULL }, body: JSON.stringify(RICH_MESSAGE) } },
    { name: "error", stream: true, reply: { status: 400, headers: { "content-type": "application/json", "x-should-retry": "false", ...FULL }, body: errBody } },
  ];
  for (const account of ACCOUNTS) {
    for (const kind of kinds) {
      await freshAccounts();
      nextReplies = [kind.reply];
      const r = await send(plain(account.prefix + "claude-opus-5-5", kind.stream));
      nextReplies = [];
      const need = Object.keys(FULL).filter((k) => k === "request-id" || k.startsWith("anthropic-ratelimit-"));
      if (kind.name === "error") need.push("x-should-retry");
      const missing = need.filter((k) => r.headers[k] !== (FULL[k] ?? kind.reply.headers[k as keyof typeof kind.reply.headers]));
      const leaked = ["anthropic-organization-id", "anthropic-workspace-id", "cf-ray", "server", "via"].filter((k) => r.headers[k] !== undefined);
      info(`I ${account.kind} ${kind.name}: status ${r.status}; upstream headers that reached the client: ${Object.keys(FULL).filter((k) => r.headers[k] === FULL[k]).join(",")}`);
      check(`I ${account.kind} ${kind.name}: request-id and every plan-limit header of a real-sized set reach the client`, missing.length === 0, `missing ${missing.join(",")}`);
      check(`I ${account.kind} ${kind.name}: no other upstream header (organization or workspace id, server, proxy) reaches the gateway's clients`, leaked.length === 0, `passed: ${leaked.join(",")}`);
      if (kind.name !== "error") {
        // the allowlist is for the upstream's headers only: the gateway's own still reach the client
        const own = Object.keys(r.headers).filter((k) => k.startsWith("x-trouteai-"));
        check(`I ${account.kind} ${kind.name}: the gateway's own x-trouteai-* headers (prompt cache, answering model) still reach the client`, own.includes("x-trouteai-model") && own.some((k) => /cache/.test(k)), own.join(","));
      }
    }
  }
}

// ---- C. errors -----------------------------------------------------------------------------------
const ERRS: Array<{ status: number; type: string; headers?: Record<string, string> }> = [
  { status: 400, type: "invalid_request_error" },
  { status: 404, type: "not_found_error" },
  { status: 413, type: "request_too_large" },
  { status: 500, type: "api_error" },
  { status: 529, type: "overloaded_error" },
  { status: 403, type: "permission_error" },
  { status: 401, type: "authentication_error" },
  { status: 429, type: "rate_limit_error", headers: { "retry-after": "17", "anthropic-ratelimit-unified-status": "rejected", "anthropic-ratelimit-unified-reset": "1893456000", "anthropic-ratelimit-unified-representative-claim": "five_hour" } },
];
if (part("C")) for (const account of ACCOUNTS) {
  for (const e of ERRS) {
    await freshAccounts();
    const errBody = JSON.stringify({ type: "error", error: { type: e.type, message: `fake ${e.status} message` }, request_id: "req_err_1" });
    const reply = { status: e.status, headers: { "content-type": "application/json", "request-id": "req_err_1", "x-should-retry": e.status >= 500 || e.status === 429 ? "true" : "false", ...(e.headers || {}) }, body: errBody };
    nextReplies = Array.from({ length: 20 }, () => reply);
    const r = await send(plain(account.prefix + "claude-opus-5-5", true));
    nextReplies = [];
    let parsed: any = null;
    try {
      parsed = JSON.parse(r.text);
    } catch {}
    dump({ part: "C", account: account.kind, upstreamStatus: e.status, status: r.status, headers: r.headers, client: r.text, tries: r.upstream.length });
    info(
      `C ${account.kind} ${e.status}: client status=${r.status} type=${parsed?.error?.type ?? "?"} retry-after=${r.headers["retry-after"] ?? "-"} x-should-retry=${r.headers["x-should-retry"] ?? "-"} request-id=${r.headers["request-id"] ?? "-"} unified-status=${r.headers["anthropic-ratelimit-unified-status"] ?? "-"} upstream tries=${r.upstream.length} msg=${JSON.stringify(parsed?.error?.message ?? r.text.slice(0, 120)).slice(0, 160)}`
    );
    check(`C ${account.kind} ${e.status}: the client gets the upstream status`, r.status === e.status, `got ${r.status}`);
    check(
      `C ${account.kind} ${e.status}: the error keeps the upstream's type and message`,
      parsed?.type === "error" && parsed?.error?.type === e.type && String(parsed?.error?.message ?? "").includes(`fake ${e.status} message`),
      r.text.slice(0, 200)
    );
    check(`C ${account.kind} ${e.status}: the upstream's request-id reaches the client`, r.headers["request-id"] === "req_err_1", `got ${r.headers["request-id"] ?? "(absent)"}`);
    if (e.status !== 401) {
      check(`C ${account.kind} ${e.status}: the upstream's x-should-retry reaches the client`, r.headers["x-should-retry"] === reply.headers["x-should-retry"], `got ${r.headers["x-should-retry"] ?? "(absent)"}`);
    }
    if (e.status === 401) {
      const msg = String(parsed?.error?.message ?? "");
      check(
        `C ${account.kind} 401: the message says the gateway's own account was refused and must be connected again in the gateway; the coding tool does not retry`,
        /account connected in this gateway was refused/.test(msg) && /Connect that account again in the gateway/.test(msg) && r.headers["x-should-retry"] === "false",
        msg
      );
    }
    if (e.headers?.["retry-after"]) {
      check(`C ${account.kind} ${e.status}: one retry-after, the upstream's`, r.headers["retry-after"] === e.headers["retry-after"], `got ${r.headers["retry-after"]}`);
    }
    if ([400, 403, 404, 413].includes(e.status)) {
      check(`C ${account.kind} ${e.status}: not retried`, r.upstream.length === 1, `${r.upstream.length} tries`);
    }
    if (e.status === 403) {
      const conns = (await getProviderConnections({ provider: account.prefix.replace("/", "") })) as Array<{ isActive?: boolean; testStatus?: string }>;
      check(`C ${account.kind} 403: a 403 that is not about the account leaves the account as it was`, conns.length === 1 && conns[0].isActive !== false && conns[0].testStatus !== "banned", JSON.stringify(conns.map((c) => [c.isActive, c.testStatus])));
    }
  }
}

// a 403 that says the organization itself is disabled switches the subscription account off
if (part("C")) {
  await freshAccounts();
  const body = JSON.stringify({ type: "error", error: { type: "permission_error", message: "This organization has been disabled." }, request_id: "req_err_2" });
  nextReplies = [{ status: 403, headers: { "content-type": "application/json", "request-id": "req_err_2" }, body }];
  const r = await send(plain("claude/claude-opus-5-5", true));
  nextReplies = [];
  const conns = (await getProviderConnections({ provider: "claude" })) as Array<{ isActive?: boolean; testStatus?: string }>;
  info(`C subscription 403 organization disabled: client status=${r.status} ${r.text.slice(0, 200)}`);
  check("C subscription 403: an organization that is disabled switches the account off", conns.length === 1 && conns[0].isActive === false, JSON.stringify(conns.map((c) => [c.isActive, c.testStatus])));
}

write(failed ? `\n${failed} FAILED` : "\nall passed");
process.exit(failed ? 1 : 0);
