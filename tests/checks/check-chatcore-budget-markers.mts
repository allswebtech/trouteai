// handleChatCore end to end, with fetch answering in place of the provider:
// - A connection with a tokens-per-minute budget counts each request's prompt-token estimate
//   against it (streamed and not), so a long prompt uses up the budget and a short one does not.
// - Claude Code on Anthropic's own API: its cache markers reach the service as it set them; the
//   gateway adds none, whether the request caches or not.
// - The family fallback answers nothing while the setting is off (the shared policy's switch).
// Fake data only; no network. Run from the repository root:
//   sh tests/checks/run.sh check-chatcore-budget-markers.mts
process.on("warning", () => {});
for (const level of ["log", "info", "debug", "warn", "error"] as const) console[level] = () => {};
const { handleChatCore } = await import("../../open-sse/handlers/chatCore.ts");
const { initTranslators } = await import("../../open-sse/translator/index.ts");
const rl = await import("../../open-sse/services/rateLimitManager.ts");
const { getMinuteTokenUsage } =
  await import("../../open-sse/services/rateLimitManager/tokenBudget.ts");
const { createRequestFamilyFallback } =
  await import("../../open-sse/services/modelFamilyFallbackPolicy.ts");
await initTranslators();

let failed = 0;
const check = (name: string, ok: boolean, detail = "") => {
  if (!ok) failed++;
  process.stdout.write(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}\n`);
};

const quiet = { info() {}, warn() {}, debug() {}, error() {} };
const CLAUDE_CODE_UA = "claude-cli/9.9.9 (external, cli)";
const openAiAnswer = {
  id: "c1",
  object: "chat.completion",
  choices: [{ index: 0, message: { role: "assistant", content: "ok" }, finish_reason: "stop" }],
  usage: { prompt_tokens: 3, completion_tokens: 1, total_tokens: 4 },
};
const openAiSse =
  `data: ${JSON.stringify({ id: "c1", object: "chat.completion.chunk", choices: [{ index: 0, delta: { role: "assistant", content: "ok" }, finish_reason: null }] })}\n\n` +
  `data: ${JSON.stringify({ id: "c1", object: "chat.completion.chunk", choices: [{ index: 0, delta: {}, finish_reason: "stop" }], usage: { prompt_tokens: 3, completion_tokens: 1, total_tokens: 4 } })}\n\n` +
  "data: [DONE]\n\n";
const claudeAnswer = {
  id: "msg_fake1",
  type: "message",
  role: "assistant",
  model: "claude-sonnet-4-5",
  content: [{ type: "text", text: "ok" }],
  stop_reason: "end_turn",
  usage: { input_tokens: 3, output_tokens: 1 },
};

async function send(opts: {
  provider: string;
  model: string;
  body: Record<string, unknown>;
  endpoint?: string;
  headers?: Record<string, string>;
  connectionId?: string | null;
  sse?: string;
  answer?: unknown;
}) {
  const sent: any[] = [];
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async (_url: unknown, init: { body?: string } = {}) => {
    try {
      sent.push(JSON.parse(String(init.body || "null")));
    } catch {
      sent.push(null);
    }
    if (opts.sse) {
      return new Response(opts.sse, {
        status: 200,
        headers: { "content-type": "text/event-stream" },
      });
    }
    return new Response(JSON.stringify(opts.answer ?? openAiAnswer), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  }) as never;
  try {
    const result: any = await handleChatCore({
      body: opts.body,
      modelInfo: { provider: opts.provider, model: opts.model },
      credentials: { apiKey: "fake-api-key-0000" },
      clientRawRequest: {
        endpoint: opts.endpoint ?? "/v1/chat/completions",
        body: opts.body,
        headers: opts.headers ?? {},
      },
      connectionId: opts.connectionId ?? null,
      log: quiet,
    } as never);
    if (result?.response) await result.response.text();
    return { sent, status: result?.response?.status as number | undefined };
  } finally {
    globalThis.fetch = realFetch;
  }
}

// ---- The prompt-token estimate reaches the connection's TPM budget ----------------------------
{
  // The first request loads the gateway's state (the rate-limit settings among it): switch the
  // limiter on after it, as the dashboard would.
  await send({
    provider: "openai",
    model: "gpt-4o-mini",
    body: { model: "gpt-4o-mini", stream: false, messages: [{ role: "user", content: "warm" }] },
  });
  const long = "word ".repeat(4000);
  for (const stream of [false, true]) {
    const connectionId = `conn-tpm-${stream ? "stream" : "json"}`;
    rl.enableRateLimitProtection(connectionId);
    rl.refreshConnectionRateLimits(connectionId, { tpm: 1_000_000 });
    const key = `openai:${connectionId}`;
    const before = getMinuteTokenUsage(key);
    const r = await send({
      provider: "openai",
      model: "gpt-4o-mini",
      body: { model: "gpt-4o-mini", stream, messages: [{ role: "user", content: long }] },
      connectionId,
      ...(stream ? { sse: openAiSse } : {}),
    });
    const used = getMinuteTokenUsage(key) - before;
    check(
      `${stream ? "streamed" : "not streamed"}: a long prompt counts its estimate in the budget`,
      r.status === 200 && used >= 1000,
      `status=${r.status} counted=${used}`
    );
    const before2 = getMinuteTokenUsage(key);
    await send({
      provider: "openai",
      model: "gpt-4o-mini",
      body: { model: "gpt-4o-mini", stream, messages: [{ role: "user", content: "hi" }] },
      connectionId,
      ...(stream ? { sse: openAiSse } : {}),
    });
    const used2 = getMinuteTokenUsage(key) - before2;
    check(
      `${stream ? "streamed" : "not streamed"}: a short prompt counts only a few tokens`,
      used2 > 0 && used2 < 100,
      `counted=${used2}`
    );
    rl.disableRateLimitProtection(connectionId);
  }
}

// ---- Claude Code on Anthropic: its markers as sent, none added -------------------------------
{
  const body = (systemMarker: boolean) => ({
    model: "claude-sonnet-4-5",
    max_tokens: 50,
    stream: false,
    system: [
      {
        type: "text",
        text: "You are a coding agent.",
        ...(systemMarker ? { cache_control: { type: "ephemeral" } } : {}),
      },
    ],
    messages: [
      { role: "user", content: [{ type: "text", text: "one" }] },
      { role: "assistant", content: [{ type: "text", text: "two" }] },
      { role: "user", content: [{ type: "text", text: "three" }] },
    ],
  });
  const lastUserMarked = (s: any) => {
    const messages = Array.isArray(s?.messages) ? s.messages : [];
    const last = [...messages].reverse().find((m: any) => m?.role === "user");
    const blocks = Array.isArray(last?.content) ? last.content : [];
    return !!blocks[blocks.length - 1]?.cache_control;
  };
  const markers = (s: any) => (JSON.stringify(s ?? {}).match(/"cache_control"/g) ?? []).length;
  for (const provider of ["anthropic", "claude"]) {
    const client = body(true);
    const before = JSON.stringify(client);
    const { sent } = await send({
      provider,
      model: "claude-sonnet-4-5",
      body: client,
      endpoint: "/v1/messages",
      headers: { "user-agent": CLAUDE_CODE_UA },
      answer: claudeAnswer,
    });
    check(
      `${provider} + Claude Code that caches: its one marker reaches the service, none is added`,
      markers(sent[0]) === 1 && !lastUserMarked(sent[0]),
      String(markers(sent[0]))
    );
    check(
      `${provider} + Claude Code that caches: the client's body is not changed`,
      JSON.stringify(client) === before
    );
    const { sent: plain } = await send({
      provider,
      model: "claude-sonnet-4-5",
      body: body(false),
      endpoint: "/v1/messages",
      headers: { "user-agent": CLAUDE_CODE_UA },
      answer: claudeAnswer,
    });
    check(
      `${provider} + Claude Code without markers: none is added`,
      markers(plain[0]) === 0,
      String(markers(plain[0]))
    );
  }
}

// ---- Family fallback off: no other model of the family ----------------------------------------
{
  const off = createRequestFamilyFallback("openai", { enabled: false });
  check(
    "family fallback off: no next model",
    (await off.getNext("gpt-4o", new Set(["gpt-4o"]))) === null
  );
  check(
    "family fallback off: no model with a larger window",
    (await off.getForContextOverflow("gpt-4o", new Set(["gpt-4o"]))) === null
  );
}

process.exit(failed ? 1 : 0);
