// Reasoning replay end to end through handleChatCore, for DeepSeek V4 (which refuses a later turn
// without its reasoning): an answer's reasoning is stored by the write side, and the next request
// of the same API key gets it back on that assistant turn, for a tool-call turn and for a plain
// turn, streamed or not. Another API key reusing the same call id never gets it.
// The write side keys entries by the caller's scope; the translator's read side must use the same
// scope, so this check fails when only one side is in place.
// Fake data only; no network. Run from the repository root:
//   sh tests/checks/run.sh check-handoff-reasoning-replay-e2e.mts
process.on("warning", () => {});
for (const level of ["log", "info", "debug", "warn", "error"] as const) console[level] = () => {};
const { handleChatCore } = await import("../../open-sse/handlers/chatCore.ts");
const { initTranslators } = await import("../../open-sse/translator/index.ts");
await initTranslators();

let failed = 0;
const check = (name: string, ok: boolean, detail = "") => {
  if (!ok) failed++;
  process.stdout.write(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}\n`);
};
const quiet = { info() {}, warn() {}, debug() {}, error() {} };
const PROVIDER = "deepseek";
const MODEL = "deepseek-v4-pro";

async function send(body: Record<string, unknown>, apiKeyId: string, reply: unknown) {
  const sent: any[] = [];
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async (_url: unknown, init: { body?: string } = {}) => {
    sent.push(JSON.parse(String(init.body || "null")));
    return typeof reply === "string"
      ? new Response(reply, { status: 200, headers: { "content-type": "text/event-stream" } })
      : new Response(JSON.stringify(reply), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
  }) as never;
  try {
    const result: any = await handleChatCore({
      body,
      modelInfo: { provider: PROVIDER, model: MODEL },
      credentials: { apiKey: "fake-api-key-0000" },
      clientRawRequest: { endpoint: "/v1/chat/completions", body, headers: {} },
      apiKeyInfo: { id: apiKeyId },
      connectionId: null,
      log: quiet,
    } as never);
    if (result?.response) await result.response.text();
    // A streamed answer is assembled and stored after the client's stream ends.
    await new Promise((resolve) => setTimeout(resolve, 50));
    return sent;
  } finally {
    globalThis.fetch = realFetch;
  }
}

const usage = { prompt_tokens: 3, completion_tokens: 1, total_tokens: 4 };
const toolAnswer = (callId: string, reasoning: string) => ({
  id: "chatcmpl-t",
  object: "chat.completion",
  model: MODEL,
  choices: [
    {
      index: 0,
      message: {
        role: "assistant",
        content: null,
        reasoning_content: reasoning,
        tool_calls: [
          { id: callId, type: "function", function: { name: "weather", arguments: "{}" } },
        ],
      },
      finish_reason: "tool_calls",
    },
  ],
  usage,
});
const chunk = (delta: Record<string, unknown>, finish: string | null = null, last = false) =>
  `data: ${JSON.stringify({
    id: "c-e2e",
    object: "chat.completion.chunk",
    model: MODEL,
    choices: [{ index: 0, delta, finish_reason: finish }],
    ...(last ? { usage } : {}),
  })}\n\n`;
const toolSse = (callId: string, reasoning: string) =>
  chunk({ role: "assistant", reasoning_content: reasoning }) +
  chunk({
    tool_calls: [
      { index: 0, id: callId, type: "function", function: { name: "weather", arguments: "{}" } },
    ],
  }) +
  chunk({}, "tool_calls", true) +
  "data: [DONE]\n\n";
const plainAnswer = (text: string, reasoning: string) => ({
  id: "chatcmpl-p",
  object: "chat.completion",
  model: MODEL,
  choices: [
    {
      index: 0,
      message: { role: "assistant", content: text, reasoning_content: reasoning },
      finish_reason: "stop",
    },
  ],
  usage,
});
const plainSse = (text: string, reasoning: string) =>
  chunk({ role: "assistant", reasoning_content: reasoning }) +
  chunk({ content: text }) +
  chunk({}, "stop", true) +
  "data: [DONE]\n\n";
const tools = [{ type: "function", function: { name: "weather", parameters: { type: "object" } } }];
const nextAnswer = plainAnswer("done", "next turn");

for (const stream of [false, true]) {
  const mode = stream ? "streamed" : "not streamed";

  // ---- A tool-call turn ----
  {
    // Clients reuse ids such as call_0 across conversations; each mode has its own API key.
    const callId = "call_0";
    const key = `key-tool-${mode}`;
    const reasoning = `tool reasoning, ${mode}`;
    const question = { role: "user", content: `weather? (${mode})` };
    await send(
      { model: "m", stream, tools, messages: [question] },
      key,
      stream ? toolSse(callId, reasoning) : toolAnswer(callId, reasoning)
    );
    const history = [
      question,
      {
        role: "assistant",
        content: null,
        tool_calls: [
          { id: callId, type: "function", function: { name: "weather", arguments: "{}" } },
        ],
      },
      { role: "tool", tool_call_id: callId, content: "sunny" },
    ];
    const next = { model: "m", stream: false, tools, messages: history };
    const own = await send(structuredClone(next), key, nextAnswer);
    const ownTurn = own[0]?.messages?.find((m: any) => m?.role === "assistant");
    check(
      `tool-call turn, ${mode}: the next request of the same key gets the reasoning back`,
      ownTurn?.reasoning_content === reasoning,
      JSON.stringify(ownTurn?.reasoning_content ?? null)
    );
    const other = await send(structuredClone(next), `${key}-other`, nextAnswer);
    const otherTurn = other[0]?.messages?.find((m: any) => m?.role === "assistant");
    check(
      `tool-call turn, ${mode}: another API key reusing ${callId} does not get it`,
      otherTurn?.reasoning_content !== reasoning,
      JSON.stringify(otherTurn?.reasoning_content ?? null)
    );
  }

  // ---- A plain turn ----
  {
    const key = `key-plain-${mode}`;
    const reasoning = `plain reasoning, ${mode}`;
    const text = `It is sunny (${mode}).`;
    const question = { role: "user", content: `weather today? (${mode})` };
    await send(
      { model: "m", stream, messages: [question] },
      key,
      stream ? plainSse(text, reasoning) : plainAnswer(text, reasoning)
    );
    const next = {
      model: "m",
      stream: false,
      messages: [
        question,
        { role: "assistant", content: text },
        { role: "user", content: "and tomorrow?" },
      ],
    };
    const own = await send(structuredClone(next), key, nextAnswer);
    const ownTurn = own[0]?.messages?.find((m: any) => m?.role === "assistant");
    check(
      `plain turn, ${mode}: the next request of the same key gets the reasoning back`,
      ownTurn?.reasoning_content === reasoning,
      JSON.stringify(ownTurn?.reasoning_content ?? null)
    );
    const other = await send(structuredClone(next), `${key}-other`, nextAnswer);
    const otherTurn = other[0]?.messages?.find((m: any) => m?.role === "assistant");
    check(
      `plain turn, ${mode}: another API key with the same transcript does not get it`,
      otherTurn?.reasoning_content !== reasoning,
      JSON.stringify(otherTurn?.reasoning_content ?? null)
    );
  }
}

process.stdout.write(failed === 0 ? "PASS  all\n" : `FAIL  ${failed} case(s)\n`);
process.exit(failed === 0 ? 0 : 1);
