// Request and answer wiring of handleChatCore, end to end with fetch answering in place of the
// provider:
// - Claude -> Claude passthrough: output_config.format reaches the subscription and the API-key
//   provider and is removed for a third-party host without changing the client's object (a combo
//   sends that object again); Claude Code's inline tool_addition blocks move into tools[] for a
//   third-party host and stay for Anthropic; foreign server_tool_use blocks (and their results)
//   are dropped for Anthropic only; a marker-less body gets prompt-cache breakpoints on Anthropic,
//   a body with its own markers and a Claude Code body (subscription or API key) are left as sent.
// - A custom OpenAI-compatible provider keeps a Responses request's custom tool as its
//   { input } function, not a schema-less one, and its nameless hosted tools (file_search,
//   code_interpreter, mcp, web_search) are left out instead of failing the request.
// - Non-streamed answers get the request's tool schemas: a Claude client gets the tool name it
//   declared, and a Responses client gets custom_tool_call items and the collaboration plaintext
//   marker, as streamed answers do.
// - Idempotency: two API keys with the same Idempotency-Key get separate answers, the same key
//   gets the replay, and the replay window set in Settings is the one used.
// - OpenRouter's anthropic/* models keep a Claude Code client's cache_control markers (the
//   decision; other OpenRouter models do not).
// - Semantic cache: the stored entry carries the answer's real cost, a hit closes its own
//   pending entry, not an older one on the same model and connection, and a hit is replayed in
//   the format the client reads even when that depends on the user agent given apart from the
//   headers.
// - Reasoning replay: the reasoning of tool call call_0 is stored under the caller's key, so
//   another API key reusing call_0 finds nothing; the reasoning of an answer without a tool call
//   is stored only for a provider that reads it back (DeepSeek), streamed or not.
// - Gemini: a tool name Gemini must sanitize comes back to an OpenAI client as declared,
//   streamed and not.
// - Streaming with a caller's PII transform: the assembled (unmasked) answer is not stored.
// Fake data only; no network. Run from the repository root:
//   sh tests/checks/run.sh check-handoff-chatcore-pipeline.mts
process.on("warning", () => {});
for (const level of ["log", "info", "debug", "warn", "error"] as const) console[level] = () => {};
const { handleChatCore } = await import("../../open-sse/handlers/chatCore.ts");
const { initTranslators } = await import("../../open-sse/translator/index.ts");
const rc = await import("../../open-sse/services/reasoningCache.ts");
const usage = await import("../../src/lib/usage/usageHistory.ts");
const { getDbInstance } = await import("../../src/lib/db/core.ts");
await initTranslators();

let failed = 0;
const check = (name: string, ok: boolean, detail = "") => {
  if (!ok) failed++;
  process.stdout.write(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}\n`);
};

const quiet = { info() {}, warn() {}, debug() {}, error() {} };
const CLAUDE_CODE_UA = "claude-cli/9.9.9 (external, cli)";

type SendOptions = {
  provider: string;
  model: string;
  body: Record<string, unknown>;
  endpoint?: string;
  headers?: Record<string, string>;
  answer?: unknown;
  apiKeyInfo?: Record<string, unknown> | null;
  connectionId?: string | null;
  createPiiTransform?: unknown;
  providerSpecificData?: Record<string, unknown>;
  sse?: string;
  userAgent?: string;
  log?: Record<string, unknown>;
};

const claudeAnswer = (model: string) => ({
  id: "msg_fake1",
  type: "message",
  role: "assistant",
  model,
  content: [{ type: "text", text: "ok" }],
  stop_reason: "end_turn",
  usage: { input_tokens: 3, output_tokens: 1 },
});

async function send(opts: SendOptions) {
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
    return new Response(JSON.stringify(opts.answer ?? claudeAnswer(opts.model)), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  }) as never;
  try {
    const result: any = await handleChatCore({
      body: opts.body,
      modelInfo: { provider: opts.provider, model: opts.model },
      credentials: {
        apiKey: "fake-api-key-0000",
        ...(opts.providerSpecificData ? { providerSpecificData: opts.providerSpecificData } : {}),
      },
      clientRawRequest: {
        endpoint: opts.endpoint ?? "/v1/messages",
        body: opts.body,
        headers: opts.headers ?? {},
      },
      apiKeyInfo: opts.apiKeyInfo ?? null,
      connectionId: opts.connectionId ?? null,
      createPiiTransform: opts.createPiiTransform ?? null,
      ...(opts.userAgent ? { userAgent: opts.userAgent } : {}),
      log: opts.log ?? quiet,
    } as never);
    const text = result?.response ? await result.response.text() : "";
    let json: any = null;
    try {
      json = JSON.parse(text);
    } catch {
      json = null;
    }
    return { sent, text, json, headers: result?.response?.headers as Headers | undefined };
  } finally {
    globalThis.fetch = realFetch;
  }
}

// ---- Claude passthrough: output_config.format -------------------------------------------------
{
  const body = () => ({
    model: "m",
    max_tokens: 50,
    stream: false,
    output_config: { format: { type: "json_schema", schema: { type: "object" } }, effort: "low" },
    messages: [{ role: "user", content: "hi" }],
  });
  for (const provider of ["claude", "anthropic"]) {
    const { sent } = await send({ provider, model: "claude-sonnet-4-5", body: body() });
    check(
      `${provider}: output_config.format reaches the provider`,
      sent[0]?.output_config?.format?.type === "json_schema",
      JSON.stringify(sent[0]?.output_config)
    );
  }
  const clientBody = body();
  const before = JSON.stringify(clientBody);
  const { sent } = await send({ provider: "minimax", model: "MiniMax-M2", body: clientBody });
  check(
    "minimax: output_config.format removed, effort kept",
    sent[0]?.output_config?.format === undefined && sent[0]?.output_config?.effort === "low",
    JSON.stringify(sent[0]?.output_config)
  );
  check(
    "minimax: the client's output_config is not changed",
    JSON.stringify(clientBody) === before
  );

  const formatOnly = { ...body(), output_config: { format: { type: "json_schema" } } };
  const { sent: sent2 } = await send({
    provider: "minimax",
    model: "MiniMax-M2",
    body: formatOnly,
  });
  check("minimax: an output_config left empty is removed", !("output_config" in (sent2[0] ?? {})));
  check(
    "minimax: the format-only client object is not changed",
    (formatOnly.output_config as any).format?.type === "json_schema"
  );

  // The legacy top-level output_format migrates into a copy of output_config.
  const legacy: any = {
    ...body(),
    output_config: { effort: "high" },
    output_format: { type: "x" },
  };
  const { sent: sent3 } = await send({
    provider: "anthropic",
    model: "claude-sonnet-4-5",
    body: legacy,
  });
  check(
    "anthropic: output_format moves to output_config.format",
    sent3[0]?.output_config?.format?.type === "x" && sent3[0]?.output_format === undefined
  );
  check(
    "anthropic: the client's output_config object is not written into",
    legacy.output_config.format === undefined
  );
}

// ---- Claude passthrough: deferred tools ------------------------------------------------------
{
  const body = () => ({
    model: "m",
    max_tokens: 50,
    stream: false,
    tools: [{ name: "Read", input_schema: { type: "object" } }],
    messages: [
      {
        role: "user",
        content: [
          { type: "text", text: "hi" },
          {
            type: "tool_addition",
            tool: {
              type: "tool_definition",
              definition: { name: "mcp__x__search", input_schema: { type: "object" } },
            },
          },
        ],
      },
    ],
  });
  const names = (s: any) => (Array.isArray(s?.tools) ? s.tools.map((t: any) => t?.name) : []);
  const hasAddition = (s: any) => JSON.stringify(s?.messages ?? []).includes('"tool_addition"');
  const { sent } = await send({ provider: "minimax", model: "MiniMax-M2", body: body() });
  check(
    "minimax: the deferred MCP tool is in tools[]",
    names(sent[0]).includes("mcp__x__search") && names(sent[0]).includes("Read"),
    names(sent[0]).join(",")
  );
  check("minimax: no tool_addition block is sent", !hasAddition(sent[0]));
  const { sent: sentA } = await send({
    provider: "anthropic",
    model: "claude-sonnet-4-5",
    body: body(),
  });
  check("anthropic: the tool_addition block stays inline", hasAddition(sentA[0]));
}

// ---- Claude passthrough: foreign server_tool_use ids ---------------------------------------
{
  const body = () => ({
    model: "m",
    max_tokens: 50,
    stream: false,
    messages: [
      { role: "user", content: "look at this" },
      {
        role: "assistant",
        content: [
          { type: "server_tool_use", id: "call_abc", name: "analyze_image", input: {} },
          { type: "web_search_tool_result", tool_use_id: "call_abc", content: [] },
        ],
      },
      { role: "user", content: "and now?" },
      {
        role: "assistant",
        content: [
          { type: "server_tool_use", id: "srvtoolu_ok_1", name: "web_search", input: {} },
          { type: "web_search_tool_result", tool_use_id: "srvtoolu_ok_1", content: [] },
          { type: "text", text: "found" },
        ],
      },
      { role: "user", content: "thanks" },
    ],
  });
  const ids = (s: any) =>
    (s?.messages ?? []).flatMap((m: any) =>
      Array.isArray(m.content)
        ? m.content.map((b: any) => b.id ?? b.tool_use_id).filter(Boolean)
        : []
    );
  for (const provider of ["claude", "anthropic"]) {
    const clientBody = body();
    const before = JSON.stringify(clientBody);
    const { sent } = await send({ provider, model: "claude-sonnet-4-5", body: clientBody });
    const sentIds = ids(sent[0]);
    check(
      `${provider}: the foreign server_tool_use and its result are dropped`,
      !sentIds.includes("call_abc"),
      sentIds.join(",")
    );
    check(
      `${provider}: Anthropic's own server_tool_use stays`,
      sentIds.filter((id: string) => id === "srvtoolu_ok_1").length === 2
    );
    check(
      `${provider}: the turn left empty is removed`,
      !(sent[0]?.messages ?? []).some(
        (m: any) => Array.isArray(m.content) && m.content.length === 0
      )
    );
    check(
      `${provider}: the client's history is not changed`,
      JSON.stringify(clientBody) === before
    );
  }
  const { sent } = await send({ provider: "minimax", model: "MiniMax-M2", body: body() });
  check("minimax: its own history is sent as it is", ids(sent[0]).includes("call_abc"));
}

// ---- Claude passthrough: prompt-cache breakpoints --------------------------------------------
{
  const body = () => ({
    model: "m",
    max_tokens: 50,
    stream: false,
    system: [{ type: "text", text: "You are helpful." }],
    tools: [{ name: "Read", input_schema: { type: "object" } }],
    messages: [
      { role: "user", content: [{ type: "text", text: "one" }] },
      { role: "assistant", content: [{ type: "text", text: "two" }] },
      { role: "user", content: [{ type: "text", text: "three" }] },
    ],
  });
  const markers = (s: any) => (JSON.stringify(s ?? {}).match(/"cache_control"/g) ?? []).length;
  const clientBody = body();
  const before = JSON.stringify(clientBody);
  const { sent } = await send({
    provider: "anthropic",
    model: "claude-sonnet-4-5",
    body: clientBody,
  });
  check(
    "anthropic: a marker-less body gets cache breakpoints",
    markers(sent[0]) > 0,
    String(markers(sent[0]))
  );
  check(
    "anthropic: the client's marker-less body is not changed",
    JSON.stringify(clientBody) === before
  );

  const own: any = body();
  own.system[0].cache_control = { type: "ephemeral" };
  const { sent: sentOwn } = await send({
    provider: "anthropic",
    model: "claude-sonnet-4-5",
    body: own,
  });
  check(
    "anthropic: a body with its own marker is left with that one marker",
    markers(sentOwn[0]) === 1
  );

  const { sent: sentMm } = await send({ provider: "minimax", model: "MiniMax-M2", body: body() });
  check("minimax: no breakpoints are added", markers(sentMm[0]) === 0);

  const { sent: sentCcKey } = await send({
    provider: "anthropic",
    model: "claude-sonnet-4-5",
    body: body(),
    headers: { "user-agent": CLAUDE_CODE_UA },
  });
  check(
    "anthropic + Claude Code without markers (a helper call): left as sent",
    markers(sentCcKey[0]) === 0,
    String(markers(sentCcKey[0]))
  );
  const { sent: sentCc } = await send({
    provider: "claude",
    model: "claude-sonnet-4-5",
    body: body(),
    headers: { "user-agent": CLAUDE_CODE_UA },
  });
  check(
    "claude + Claude Code without markers: left as sent",
    markers(sentCc[0]) === 0,
    String(markers(sentCc[0]))
  );
}

// ---- Non-streamed answers get the request's tool schemas -------------------------------------
{
  // A Claude client to an OpenAI-format provider: the declared spelling comes back.
  const body = {
    model: "m",
    max_tokens: 50,
    stream: false,
    tools: [
      { name: "CronCreate", description: "x", input_schema: { type: "object", properties: {} } },
    ],
    messages: [{ role: "user", content: "schedule it" }],
  };
  const answer = {
    id: "chatcmpl-1",
    object: "chat.completion",
    model: "gpt-4o-mini",
    choices: [
      {
        index: 0,
        message: {
          role: "assistant",
          content: null,
          tool_calls: [
            { id: "call_1", type: "function", function: { name: "croncreate", arguments: "{}" } },
          ],
        },
        finish_reason: "tool_calls",
      },
    ],
    usage: { prompt_tokens: 3, completion_tokens: 1, total_tokens: 4 },
  };
  const { json } = await send({ provider: "openai", model: "gpt-4o-mini", body, answer });
  const toolUse = (json?.content ?? []).find((b: any) => b?.type === "tool_use");
  check(
    "Claude client, non-streamed: the tool name has the declared spelling",
    toolUse?.name === "CronCreate",
    JSON.stringify(toolUse)
  );
}
{
  // A Responses client to a Chat provider: custom tool and collaboration calls.
  const body = {
    model: "m",
    stream: false,
    input: [{ role: "user", content: [{ type: "input_text", text: "go" }] }],
    tools: [
      { type: "custom", name: "apply_patch", description: "patch" },
      {
        type: "namespace",
        name: "collaboration",
        tools: [
          {
            type: "function",
            name: "spawn_agent",
            parameters: { type: "object", properties: { task: { type: "string" } } },
          },
        ],
      },
    ],
  };
  const first = await send({
    provider: "openai",
    model: "gpt-4o-mini",
    body,
    endpoint: "/v1/responses",
    answer: { id: "x", object: "chat.completion", choices: [], usage: {} },
  });
  const sentNames = (first.sent[0]?.tools ?? []).map((t: any) => t?.function?.name ?? t?.name);
  const spawnWire = sentNames.find(
    (n: string) => typeof n === "string" && n.includes("spawn_agent")
  );
  const answer = {
    id: "chatcmpl-2",
    object: "chat.completion",
    model: "gpt-4o-mini",
    choices: [
      {
        index: 0,
        message: {
          role: "assistant",
          content: null,
          tool_calls: [
            {
              id: "call_p",
              type: "function",
              function: { name: "apply_patch", arguments: JSON.stringify({ input: "*** Begin" }) },
            },
            {
              id: "call_s",
              type: "function",
              function: {
                name: spawnWire ?? "collaboration__spawn_agent",
                arguments: '{"task":"t"}',
              },
            },
          ],
        },
        finish_reason: "tool_calls",
      },
    ],
    usage: { prompt_tokens: 3, completion_tokens: 1, total_tokens: 4 },
  };
  const { json } = await send({
    provider: "openai",
    model: "gpt-4o-mini",
    body,
    endpoint: "/v1/responses",
    answer,
  });
  const output = Array.isArray(json?.output) ? json.output : [];
  const patch = output.find((i: any) => i?.call_id === "call_p");
  const spawn = output.find((i: any) => i?.call_id === "call_s");
  check(
    "Responses client, non-streamed: the custom tool call is a custom_tool_call with its input",
    patch?.type === "custom_tool_call" && patch?.input === "*** Begin",
    JSON.stringify(patch)
  );
  check(
    "Responses client, non-streamed: the namespace call gets its namespace back",
    spawn?.type === "function_call" &&
      spawn?.namespace === "collaboration" &&
      spawn?.name === "spawn_agent",
    JSON.stringify(spawn)
  );
  check(
    "Responses client, non-streamed: the collaboration call carries the plaintext marker",
    Array.isArray(spawn?.encrypted_function_args) && spawn.encrypted_function_args.length === 0
  );
}

// ---- A custom OpenAI-compatible provider keeps Responses custom tools -------------------------
{
  const body = {
    model: "m",
    stream: false,
    input: [{ role: "user", content: [{ type: "input_text", text: "go" }] }],
    tools: [{ type: "custom", name: "apply_patch", description: "patch" }],
  };
  const { sent } = await send({
    provider: "openai-compatible-test",
    model: "some-model",
    body,
    endpoint: "/v1/responses",
    providerSpecificData: { baseUrl: "https://compat.example.test/v1" },
    answer: { id: "x", object: "chat.completion", choices: [], usage: {} },
  });
  const tool = (sent[0]?.tools ?? []).find(
    (t: any) => (t?.function?.name ?? t?.name) === "apply_patch"
  );
  const params = tool?.function?.parameters ?? tool?.parameters;
  check(
    "openai-compatible + Responses: the custom tool keeps its { input } schema",
    params?.properties?.input?.type === "string",
    JSON.stringify(tool)
  );
}

{
  // Nameless hosted tools have no function form: they are left out, the request goes through.
  const body = {
    model: "m",
    stream: false,
    input: [{ role: "user", content: [{ type: "input_text", text: "go" }] }],
    tools: [
      { type: "file_search", vector_store_ids: ["vs_1"] },
      { type: "code_interpreter", container: { type: "auto" } },
      { type: "mcp", server_label: "docs", server_url: "https://mcp.example.test" },
      { type: "web_search" },
      { type: "custom", name: "apply_patch", description: "patch" },
    ],
  };
  const { sent, json } = await send({
    provider: "openai-compatible-test",
    model: "some-model",
    body,
    endpoint: "/v1/responses",
    providerSpecificData: { baseUrl: "https://compat.example.test/v1" },
    answer: {
      id: "x",
      object: "chat.completion",
      choices: [{ index: 0, message: { role: "assistant", content: "ok" }, finish_reason: "stop" }],
      usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
    },
  });
  // web_search reaches a Chat provider as TRouteAI's own web search function (the emulation).
  const types = (sent[0]?.tools ?? []).map((t: any) => `${t?.type}:${t?.function?.name ?? ""}`);
  check(
    "openai-compatible + Responses: hosted tools without a name do not fail the request",
    sent.length === 1 && !json?.error,
    `${sent.length} call(s), ${JSON.stringify(json?.error ?? null)}`
  );
  check(
    "openai-compatible + Responses: only function tools reach the provider",
    types.length === 2 &&
      types.includes("function:apply_patch") &&
      types.every((type: string) => type.startsWith("function:")),
    types.join(",")
  );
  body.tools.forEach((tool, i) =>
    check(
      `openai-compatible + Responses: the client's tool ${i} is unchanged`,
      !("function" in tool)
    )
  );
}

// ---- Idempotency ---------------------------------------------------------------------------
{
  const chatAnswer = (text: string) => ({
    id: `chatcmpl-${text}`,
    object: "chat.completion",
    model: "gpt-4o-mini",
    choices: [{ index: 0, message: { role: "assistant", content: text }, finish_reason: "stop" }],
    usage: { prompt_tokens: 3, completion_tokens: 1, total_tokens: 4 },
  });
  const body = () => ({ model: "m", stream: false, messages: [{ role: "user", content: "idem" }] });
  const headers = { "idempotency-key": "idem-key-1" };
  const a = await send({
    provider: "openai",
    model: "gpt-4o-mini",
    body: body(),
    endpoint: "/v1/chat/completions",
    headers,
    apiKeyInfo: { id: "key-A" },
    answer: chatAnswer("for-A"),
  });
  const b = await send({
    provider: "openai",
    model: "gpt-4o-mini",
    body: body(),
    endpoint: "/v1/chat/completions",
    headers,
    apiKeyInfo: { id: "key-B" },
    answer: chatAnswer("for-B"),
  });
  check(
    "idempotency: another API key with the same key reaches the provider",
    b.sent.length === 1 && b.json?.choices?.[0]?.message?.content === "for-B",
    `${b.sent.length} call(s), ${b.json?.choices?.[0]?.message?.content}`
  );
  const a2 = await send({
    provider: "openai",
    model: "gpt-4o-mini",
    body: body(),
    endpoint: "/v1/chat/completions",
    headers,
    apiKeyInfo: { id: "key-A" },
    answer: chatAnswer("again"),
  });
  check(
    "idempotency: the same API key gets its replay",
    a.sent.length === 1 &&
      a2.sent.length === 0 &&
      a2.json?.choices?.[0]?.message?.content === "for-A",
    `${a2.sent.length} call(s), ${a2.json?.choices?.[0]?.message?.content}`
  );
}

// ---- Semantic cache: stored cost and the pending entry ---------------------------------------
{
  const chatAnswer = {
    id: "chatcmpl-sem",
    object: "chat.completion",
    model: "gpt-4o-mini",
    choices: [{ index: 0, message: { role: "assistant", content: "Blue" }, finish_reason: "stop" }],
    usage: { prompt_tokens: 1000, completion_tokens: 1000, total_tokens: 2000 },
  };
  const body = () => ({
    model: "m",
    stream: false,
    temperature: 0,
    messages: [{ role: "user", content: "Name a colour for the semantic check." }],
  });
  const opts = {
    provider: "openai",
    model: "gpt-4o-mini",
    endpoint: "/v1/chat/completions",
    apiKeyInfo: { id: "key-sem" },
    connectionId: "conn-sem",
    answer: chatAnswer,
  };
  await send({ ...opts, body: body() });
  const db: any = getDbInstance();
  const row = db
    .prepare("SELECT original_cost_usd AS cost FROM semantic_cache ORDER BY rowid DESC LIMIT 1")
    .get();
  check(
    "semantic cache: the entry stores the answer's real cost",
    row !== undefined && typeof row.cost === "number" && row.cost > 0,
    JSON.stringify(row)
  );

  usage.clearPendingRequests();
  usage.trackPendingRequest("gpt-4o-mini", "openai", "conn-sem", true);
  const olderIds = () =>
    Object.values(usage.getPendingRequests().details?.["conn-sem"] ?? {})
      .flat()
      .map((d: any) => d.id);
  const before = olderIds();
  const hit = await send({ ...opts, body: body() });
  check("semantic cache: the second request is a hit", hit.sent.length === 0);
  check(
    "semantic cache: the hit reports the stored cost as saved",
    Number(hit.headers?.get("x-trouteai-cost-saved")) > 0,
    String(hit.headers?.get("x-trouteai-cost-saved"))
  );
  const after = olderIds();
  check(
    "semantic cache: the older pending entry on the same model and connection stays open",
    before.length === 1 && after.length === 1 && after[0] === before[0],
    `${before.join(",")} -> ${after.join(",")}`
  );
  usage.clearPendingRequests();
}

// ---- Idempotency: the window set in Settings -----------------------------------------------
{
  const { updateSettings } = await import("../../src/lib/db/settings.ts");
  const chatAnswer = (text: string) => ({
    id: `chatcmpl-${text}`,
    object: "chat.completion",
    model: "gpt-4o-mini",
    choices: [{ index: 0, message: { role: "assistant", content: text }, finish_reason: "stop" }],
    usage: { prompt_tokens: 3, completion_tokens: 1, total_tokens: 4 },
  });
  const opts = {
    provider: "openai",
    model: "gpt-4o-mini",
    endpoint: "/v1/chat/completions",
    headers: { "idempotency-key": "idem-window-1" },
    apiKeyInfo: { id: "key-W" },
  };
  const body = () => ({ model: "m", stream: false, messages: [{ role: "user", content: "win" }] });
  await updateSettings({ idempotencyWindowMs: 40 });
  await send({ ...opts, body: body(), answer: chatAnswer("first") });
  await new Promise((resolve) => setTimeout(resolve, 120));
  const late = await send({ ...opts, body: body(), answer: chatAnswer("second") });
  check(
    "idempotency: past a 40 ms window set in Settings the request reaches the provider",
    late.sent.length === 1 && late.json?.choices?.[0]?.message?.content === "second",
    `${late.sent.length} call(s), ${late.json?.choices?.[0]?.message?.content}`
  );
  await updateSettings({ idempotencyWindowMs: 60_000 });
  await send({
    ...opts,
    headers: { "idempotency-key": "idem-window-2" },
    body: body(),
    answer: chatAnswer("kept"),
  });
  await new Promise((resolve) => setTimeout(resolve, 120));
  const replay = await send({
    ...opts,
    headers: { "idempotency-key": "idem-window-2" },
    body: body(),
    answer: chatAnswer("new"),
  });
  check(
    "idempotency: within a longer window set in Settings the replay is served",
    replay.sent.length === 0 && replay.json?.choices?.[0]?.message?.content === "kept",
    `${replay.sent.length} call(s), ${replay.json?.choices?.[0]?.message?.content}`
  );
  await updateSettings({ idempotencyWindowMs: 0 });
}

// ---- OpenRouter anthropic/* keeps the client's cache_control ---------------------------------
{
  // The decision is taken on the model sent upstream: OpenRouter serves several vendors and only
  // its anthropic/* models honour the markers. (Keeping them through the Claude -> OpenAI
  // conversion is the translator's part.)
  const body = () => ({
    model: "m",
    max_tokens: 50,
    stream: false,
    system: [
      { type: "text", text: "Long stable system prompt.", cache_control: { type: "ephemeral" } },
    ],
    messages: [{ role: "user", content: [{ type: "text", text: "hi" }] }],
  });
  const openaiAnswer = {
    id: "chatcmpl-or",
    object: "chat.completion",
    choices: [{ index: 0, message: { role: "assistant", content: "ok" }, finish_reason: "stop" }],
    usage: { prompt_tokens: 3, completion_tokens: 1, total_tokens: 4 },
  };
  const preserved = async (model: string) => {
    const lines: string[] = [];
    await send({
      provider: "openrouter",
      model,
      body: body(),
      headers: { "user-agent": CLAUDE_CODE_UA },
      userAgent: CLAUDE_CODE_UA,
      answer: openaiAnswer,
      log: { ...quiet, debug: (tag: unknown, msg: unknown) => lines.push(`${tag} ${msg}`) },
    });
    return lines.some((line) => line.startsWith("CACHE Preserving client cache_control"));
  };
  check(
    "openrouter anthropic/*: a Claude Code client's cache_control is kept",
    await preserved("anthropic/claude-sonnet-4.5")
  );
  check(
    "openrouter openai/*: the markers are not kept (the check above is not vacuous)",
    !(await preserved("openai/gpt-4o-mini"))
  );
}

// ---- Semantic cache: replayed in the format the client reads -------------------------------
{
  // A Responses body on the Chat endpoint is answered as Responses for a Codex CLI client; the
  // user agent comes as its own option, not in the headers.
  const codexUa = "codex-cli/9.9.9";
  const body = () => ({
    model: "m",
    stream: false,
    temperature: 0,
    input: [{ role: "user", content: [{ type: "input_text", text: "Semantic format check." }] }],
  });
  const opts = {
    provider: "openai",
    model: "gpt-4o-mini",
    endpoint: "/v1/chat/completions",
    apiKeyInfo: { id: "key-fmt" },
    userAgent: codexUa,
    answer: {
      id: "chatcmpl-fmt",
      object: "chat.completion",
      model: "gpt-4o-mini",
      choices: [
        { index: 0, message: { role: "assistant", content: "Teal" }, finish_reason: "stop" },
      ],
      usage: { prompt_tokens: 3, completion_tokens: 1, total_tokens: 4 },
    },
  };
  const first = await send({ ...opts, body: body() });
  const second = await send({ ...opts, body: body() });
  check(
    "semantic cache: the first answer is in the Responses format",
    first.json?.object === "response",
    String(first.json?.object)
  );
  check(
    "semantic cache: the second request is a hit in the same format",
    second.sent.length === 0 && second.json?.object === "response",
    `${second.sent.length} call(s), ${second.json?.object}`
  );
}

// ---- Reasoning replay is scoped to the API key -----------------------------------------------
{
  const answer = {
    id: "chatcmpl-r",
    object: "chat.completion",
    model: "deepseek-reasoner",
    choices: [
      {
        index: 0,
        message: {
          role: "assistant",
          content: null,
          reasoning_content: "thinking about the weather",
          tool_calls: [
            { id: "call_0", type: "function", function: { name: "weather", arguments: "{}" } },
          ],
        },
        finish_reason: "tool_calls",
      },
    ],
    usage: { prompt_tokens: 3, completion_tokens: 1, total_tokens: 4 },
  };
  await send({
    provider: "deepseek",
    model: "deepseek-reasoner",
    endpoint: "/v1/chat/completions",
    body: {
      model: "m",
      stream: false,
      tools: [{ type: "function", function: { name: "weather", parameters: { type: "object" } } }],
      messages: [{ role: "user", content: "weather?" }],
    },
    apiKeyInfo: { id: "key-R1" },
    answer,
  });
  const scopeR1 = rc.buildReasoningCacheScope("key-R1", null);
  const scopeR2 = rc.buildReasoningCacheScope("key-R2", null);
  check(
    "reasoning: the owner's scoped key finds call_0's reasoning",
    rc.lookupReasoning(rc.buildToolCallCacheKey(scopeR1, "call_0")) === "thinking about the weather"
  );
  check(
    "reasoning: another API key reusing call_0 finds nothing",
    rc.lookupReasoning(rc.buildToolCallCacheKey(scopeR2, "call_0")) === null
  );
  check("reasoning: the bare id is not written", rc.lookupReasoning("call_0") === null);
}

// ---- Reasoning of an answer without a tool call ---------------------------------------------
{
  const reasoningRows = () =>
    (getDbInstance() as any).prepare("SELECT COUNT(*) AS n FROM reasoning_cache").get().n as number;
  const plainAnswer = (model: string, reasoning: string) => ({
    id: "chatcmpl-plain",
    object: "chat.completion",
    model,
    choices: [
      {
        index: 0,
        message: { role: "assistant", content: "Sunny.", reasoning_content: reasoning },
        finish_reason: "stop",
      },
    ],
    usage: { prompt_tokens: 3, completion_tokens: 1, total_tokens: 4 },
  });
  const plainSse = (model: string, reasoning: string) =>
    `data: {"id":"c2","object":"chat.completion.chunk","model":"${model}","choices":[{"index":0,"delta":{"role":"assistant","reasoning_content":"${reasoning}"},"finish_reason":null}]}\n\n` +
    `data: {"id":"c2","object":"chat.completion.chunk","model":"${model}","choices":[{"index":0,"delta":{"content":"Sunny."},"finish_reason":null}]}\n\n` +
    `data: {"id":"c2","object":"chat.completion.chunk","model":"${model}","choices":[{"index":0,"delta":{},"finish_reason":"stop"}],"usage":{"prompt_tokens":3,"completion_tokens":1,"total_tokens":4}}\n\n` +
    "data: [DONE]\n\n";
  const cases = [
    { provider: "openai", model: "o4-mini", stream: false, expect: 0 },
    { provider: "openai", model: "o4-mini", stream: true, expect: 0 },
    { provider: "deepseek", model: "deepseek-v4-pro", stream: false, expect: 1 },
    { provider: "deepseek", model: "deepseek-v4-pro", stream: true, expect: 1 },
  ];
  for (const [i, c] of cases.entries()) {
    const before = reasoningRows();
    const reasoning = `plain reasoning ${i}`;
    await send({
      provider: c.provider,
      model: c.model,
      endpoint: "/v1/chat/completions",
      body: {
        model: "m",
        stream: c.stream,
        messages: [{ role: "user", content: `weather today, case ${i}?` }],
      },
      apiKeyInfo: { id: "key-plain" },
      ...(c.stream
        ? { sse: plainSse(c.model, reasoning) }
        : { answer: plainAnswer(c.model, reasoning) }),
    });
    if (c.stream) await new Promise((resolve) => setTimeout(resolve, 50));
    const added = reasoningRows() - before;
    check(
      `reasoning without a tool call, ${c.provider} ${c.stream ? "streamed" : "not streamed"}: ${
        c.expect ? "stored for the replay" : "not stored"
      }`,
      added === c.expect,
      `${added} row(s)`
    );
  }
}

// ---- Gemini: a tool name Gemini must sanitize comes back as the client declared it ------------
{
  const declared = "mcp:server/tool.name-with:colon";
  const body = (stream: boolean) => ({
    model: "m",
    stream,
    messages: [{ role: "user", content: "Look it up." }],
    tools: [
      {
        type: "function",
        function: {
          name: declared,
          description: "Look something up.",
          parameters: { type: "object", properties: { q: { type: "string" } } },
        },
      },
    ],
  });
  const geminiAnswer = (name: string) => ({
    candidates: [
      {
        content: { role: "model", parts: [{ functionCall: { name, args: { q: "x" } } }] },
        finishReason: "STOP",
        index: 0,
      },
    ],
    usageMetadata: { promptTokenCount: 3, candidatesTokenCount: 1, totalTokenCount: 4 },
    modelVersion: "gemini-2.5-flash",
  });
  // The name Gemini is sent, read from the first request, so the answer uses exactly that one.
  const probe = await send({
    provider: "gemini",
    model: "gemini-2.5-flash",
    endpoint: "/v1/chat/completions",
    body: body(false),
    answer: geminiAnswer("unused"),
  });
  const sentDeclarations = (probe.sent[0]?.tools || []).flatMap(
    (tool: any) => tool?.functionDeclarations || []
  );
  const wireName = String(sentDeclarations[0]?.name || "");
  check(
    "gemini: the declared name is sanitized on the way out (the check below is not vacuous)",
    wireName !== "" && wireName !== declared,
    wireName
  );
  const { json } = await send({
    provider: "gemini",
    model: "gemini-2.5-flash",
    endpoint: "/v1/chat/completions",
    body: body(false),
    answer: geminiAnswer(wireName),
  });
  const plainName = json?.choices?.[0]?.message?.tool_calls?.[0]?.function?.name;
  check(
    "gemini, not streamed: the client gets the tool name it declared",
    plainName === declared,
    String(plainName)
  );
  const sse = `data: ${JSON.stringify(geminiAnswer(wireName))}\n\n`;
  const streamed = await send({
    provider: "gemini",
    model: "gemini-2.5-flash",
    endpoint: "/v1/chat/completions",
    body: body(true),
    sse,
  });
  const streamedNames = streamed.text
    .split("\n")
    .filter((line) => line.startsWith("data: {"))
    .flatMap((line) => {
      try {
        const chunk = JSON.parse(line.slice(6));
        return (chunk?.choices?.[0]?.delta?.tool_calls || []).map((c: any) => c?.function?.name);
      } catch {
        return [];
      }
    })
    .filter(Boolean);
  check(
    "gemini, streamed: the client gets the tool name it declared",
    streamedNames.length > 0 && streamedNames.every((name: string) => name === declared),
    JSON.stringify(streamedNames)
  );
}

// ---- Streaming with a caller's PII transform: nothing stored ----------------------------------
{
  const sse =
    'data: {"id":"c1","object":"chat.completion.chunk","model":"gpt-4o-mini","choices":[{"index":0,"delta":{"role":"assistant","content":"Green"},"finish_reason":null}]}\n\n' +
    'data: {"id":"c1","object":"chat.completion.chunk","model":"gpt-4o-mini","choices":[{"index":0,"delta":{},"finish_reason":"stop"}],"usage":{"prompt_tokens":3,"completion_tokens":1,"total_tokens":4}}\n\n' +
    "data: [DONE]\n\n";
  const body = () => ({
    model: "m",
    stream: true,
    temperature: 0,
    messages: [{ role: "user", content: "Name a colour for the PII check." }],
  });
  const opts = {
    provider: "openai",
    model: "gpt-4o-mini",
    endpoint: "/v1/chat/completions",
    apiKeyInfo: { id: "key-pii" },
    sse,
  };
  const countRows = () =>
    (getDbInstance() as any).prepare("SELECT COUNT(*) AS n FROM semantic_cache").get().n as number;
  const rowsBefore = countRows();
  await send({ ...opts, body: body(), createPiiTransform: () => new TransformStream() });
  await new Promise((resolve) => setTimeout(resolve, 50));
  check(
    "streaming with a PII transform: the unmasked answer is not stored",
    countRows() === rowsBefore,
    `${rowsBefore} -> ${countRows()}`
  );
  await send({
    ...opts,
    body: { ...body(), messages: [{ role: "user", content: "Other colour?" }] },
  });
  await new Promise((resolve) => setTimeout(resolve, 50));
  check(
    "streaming without one: the answer is stored (the check above is not vacuous)",
    countRows() === rowsBefore + 1,
    `${rowsBefore} -> ${countRows()}`
  );
}

process.stdout.write(failed === 0 ? "PASS  all\n" : `FAIL  ${failed} case(s)\n`);
process.exit(failed === 0 ? 0 : 1);
