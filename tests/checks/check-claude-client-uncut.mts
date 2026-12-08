// The gateway's own context trimming (compressContext: tool results cut to 2,000 characters,
// older images and thinking dropped, old messages dropped) never touches a request from Claude
// Code (its user agent, helpers and SDK runs included), even with prompt compression switched
// on: Claude Code compacts by itself when it is told "prompt is too long". Every other client,
// another Messages client or one with no user agent included, keeps the trimming the operator
// turned on, as before.
// Through handleChatCore itself, with fetch answering in place of Kiro and a known window of
// 20,000 tokens (CONTEXT_LENGTH_KIRO). Fake data only; no network. Run from the repository root:
//   sh tests/checks/run.sh check-claude-client-uncut.mts
process.env.CONTEXT_LENGTH_KIRO = "20000";
for (const level of ["log", "info", "debug", "warn", "error"] as const) console[level] = () => {};
const { handleChatCore } = await import("../../open-sse/handlers/chatCore.ts");
const { crc32 } = await import("../../open-sse/executors/kiro/eventstream.ts");
const { initTranslators } = await import("../../open-sse/translator/index.ts");
const { updateCompressionSettings } = await import("../../src/lib/db/compression.ts");
await initTranslators();

let failed = 0;
const check = (name: string, ok: boolean, detail = "") => {
  if (!ok) failed++;
  process.stdout.write(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}\n`);
};

const enc = new TextEncoder();
function frame(type: string, payload: unknown): Uint8Array {
  const headerBytes: number[] = [];
  for (const [name, value] of [
    [":message-type", "event"],
    [":content-type", "application/json"],
    [":event-type", type],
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

// About 16,000 tokens at characters / 4: over the trimming line (0.7 of the window), under the
// size check's refusal line (1.1 of it), so the request goes upstream either way.
const RESULT = `${"lorem ipsum ".repeat(5300)}TAIL-MARKER`;
const quiet = { info() {}, warn() {}, debug() {}, error() {} };

async function send(endpoint: string, body: Record<string, unknown>, userAgent = "") {
  let sent = "";
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async (_url: unknown, init: { body?: string } = {}) => {
    sent = String(init.body || "");
    const frames = [
      frame("assistantResponseEvent", { content: "ok" }),
      frame("metadataEvent", { stopReason: "END_TURN" }),
      frame("contextUsageEvent", { contextUsagePercentage: 80 }),
      frame("meteringEvent", { unit: "credit", usage: 0.01 }),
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
  try {
    const result: any = await handleChatCore({
      body: structuredClone(body),
      modelInfo: { provider: "kiro", model: "claude-sonnet-5" },
      credentials: {
        accessToken: "fake-access-token",
        providerSpecificData: { profileArn: "arn:aws:codewhisperer:us-east-1:000000000000:profile/TEST" },
      },
      clientRawRequest: { endpoint, body, headers: userAgent ? { "user-agent": userAgent } : {} },
      log: quiet,
    } as never);
    const status = result?.response?.status ?? 0;
    if (result?.response) await result.response.text();
    return { sent, status };
  } finally {
    globalThis.fetch = realFetch;
  }
}

const claudeBody = {
  model: "claude-sonnet-5",
  max_tokens: 1000,
  stream: false,
  messages: [
    { role: "user", content: "read the file" },
    {
      role: "assistant",
      content: [
        { type: "thinking", thinking: "I read it.", signature: "c2ln" },
        { type: "tool_use", id: "toolu_1", name: "Read", input: { path: "a.txt" } },
      ],
    },
    {
      role: "user",
      content: [
        { type: "tool_result", tool_use_id: "toolu_1", content: RESULT },
        { type: "text", text: "summarize it" },
      ],
    },
  ],
};
const openaiBody = {
  model: "claude-sonnet-5",
  max_tokens: 1000,
  stream: false,
  messages: [
    { role: "user", content: "read the file" },
    {
      role: "assistant",
      content: null,
      tool_calls: [{ id: "call_1", type: "function", function: { name: "Read", arguments: "{}" } }],
    },
    { role: "tool", tool_call_id: "call_1", content: RESULT },
    { role: "user", content: "summarize it" },
  ],
};

await updateCompressionSettings({ enabled: true });

const claude = await send("/v1/messages", claudeBody, "claude-cli/2.1.339 (external, cli)");
check(
  "compression on, Claude Code at 80 % of a known window: Kiro gets the tool result uncut",
  claude.status === 200 && claude.sent.includes("TAIL-MARKER") && !claude.sent.includes("[truncated]"),
  `status ${claude.status}, ${claude.sent.length} characters sent, tail ${claude.sent.includes("TAIL-MARKER")}`
);
const sdkRun = await send("/v1/messages", claudeBody, "claude-cli/2.1.339 (external, sdk-ts)");
check(
  "compression on, a Claude Code SDK run: uncut as well",
  sdkRun.status === 200 && sdkRun.sent.includes("TAIL-MARKER") && !sdkRun.sent.includes("[truncated]"),
  `status ${sdkRun.status}, tail ${sdkRun.sent.includes("TAIL-MARKER")}`
);
const otherMessages = await send("/v1/messages", claudeBody, "Anthropic/JS 0.60.0");
check(
  "compression on, another Messages client (an Anthropic SDK app): trimmed as before",
  otherMessages.status === 200 &&
    !otherMessages.sent.includes("TAIL-MARKER") &&
    otherMessages.sent.includes("[truncated]"),
  `status ${otherMessages.status}, tail ${otherMessages.sent.includes("TAIL-MARKER")}`
);
const unknownMessages = await send("/v1/messages", claudeBody);
check(
  "compression on, a Messages client with no user agent: trimmed as before",
  unknownMessages.status === 200 &&
    !unknownMessages.sent.includes("TAIL-MARKER") &&
    unknownMessages.sent.includes("[truncated]"),
  `status ${unknownMessages.status}, tail ${unknownMessages.sent.includes("TAIL-MARKER")}`
);
const openai = await send("/v1/chat/completions", openaiBody);
check(
  "compression on, Chat Completions client at 80 %: the trimming the operator turned on still applies",
  openai.status === 200 && !openai.sent.includes("TAIL-MARKER") && openai.sent.includes("[truncated]"),
  `status ${openai.status}, ${openai.sent.length} characters sent, tail ${openai.sent.includes("TAIL-MARKER")}`
);

await updateCompressionSettings({ enabled: false });
const off = await send("/v1/chat/completions", openaiBody);
const offMessages = await send("/v1/messages", claudeBody, "Anthropic/JS 0.60.0");
check(
  "compression off (the default): every client's request is sent as it came",
  off.status === 200 &&
    off.sent.includes("TAIL-MARKER") &&
    offMessages.status === 200 &&
    offMessages.sent.includes("TAIL-MARKER"),
  `status ${off.status}/${offMessages.status}, tail ${off.sent.includes("TAIL-MARKER")}/${offMessages.sent.includes("TAIL-MARKER")}`
);

if (failed > 0) process.exitCode = 1;
