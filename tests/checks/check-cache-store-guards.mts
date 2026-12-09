// Semantic cache: only a whole, reusable answer is stored, and a hit is served only in the wire
// format the client reads.
// - Never stored: an answer cut by the token limit (Chat `length`, Claude `max_tokens`, Responses
//   `incomplete`, Gemini `MAX_TOKENS`), a content filter block or refusal, a "this version is no
//   longer supported" notice, an answer with tool calls, a streamed answer the stream summary may
//   have cut (text at the 64 KiB window, `_truncated`), and a streamed answer while PII masking
//   rewrote the client's copy.
// - Still stored: a normal answer, a long normal answer, a short answer that only mentions a model.
// - A streamed write is stored as a full `chat.completion` (id, object, choice index).
// - A Claude or Responses client never gets Chat SSE from a hit; Messages and Responses JSON hits
//   are served to their own clients only.
// - A hit reports the original request's cost as the saving when the write knew it.
// Run from the repository root:
//   DATA_DIR=$(mktemp -d) npx tsx --tsconfig tsconfig.json tests/checks/check-cache-store-guards.mts
process.on("warning", () => {});

const { storeSemanticCacheResponse, semanticCacheParams } =
  await import("../../open-sse/handlers/chatCore/semanticCacheStore.ts");
const { storeStreamingSemanticCacheResponse } =
  await import("../../open-sse/handlers/chatCore/streamingSemanticCacheStore.ts");
const { checkSemanticCache } = await import("../../open-sse/handlers/chatCore/semanticCache.ts");
const lib = await import("../../src/lib/semanticCache.ts");
const { appendBoundedText } = await import("../../open-sse/utils/streamHelpers.ts");

let failed = 0;
const check = (name: string, ok: boolean, detail = "") => {
  if (!ok) failed++;
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`);
};

let keyNo = 0;
const nextKey = () => `key-${++keyNo}`;
const body = (text: string) => ({ messages: [{ role: "user", content: text }], temperature: 0 });

type Hit = { status: number; text: string; headers: Headers } | null;
const ask = async (
  b: Record<string, unknown>,
  apiKeyId: string,
  opts: { stream?: boolean; endpoint?: string; clientResponseFormat?: string } = {}
): Promise<Hit> => {
  const hit = await checkSemanticCache({
    semanticCacheEnabled: true,
    body: b as Record<string, unknown> & { temperature?: number },
    clientRawRequest: { headers: {}, ...(opts.endpoint ? { endpoint: opts.endpoint } : {}) },
    model: "m",
    provider: "p",
    stream: !!opts.stream,
    reqLogger: { logConvertedResponse: () => {} },
    effectiveServiceTier: null,
    connectionId: null,
    startTime: Date.now(),
    log: null,
    persistAttemptLogs: () => {},
    apiKeyId,
    cacheParams: semanticCacheParams(b),
    ...(opts.clientResponseFormat ? { clientResponseFormat: opts.clientResponseFormat } : {}),
  });
  if (!hit) return null;
  return {
    status: hit.response.status,
    text: await hit.response.text(),
    headers: hit.response.headers,
  };
};

const storeJson = (b: Record<string, unknown>, apiKeyId: string, answer: unknown, cost?: number) =>
  storeSemanticCacheResponse({
    enabled: true,
    body: b,
    headers: {},
    translatedResponse: answer,
    model: "m",
    apiKeyId,
    usage: { prompt_tokens: 5, completion_tokens: 1 },
    log: null,
    cacheParams: semanticCacheParams(b),
    ...(cost !== undefined ? { originalCostUsd: cost } : {}),
  });

const storeStream = (
  b: Record<string, unknown>,
  apiKeyId: string,
  streamed: Record<string, unknown>,
  maskingActive?: boolean
) =>
  storeStreamingSemanticCacheResponse({
    enabled: true,
    streamStatus: 200,
    streamResponseBody: streamed,
    body: b,
    headers: {},
    model: "m",
    apiKeyId,
    streamUsage: { prompt_tokens: 5, completion_tokens: 1 },
    log: null,
    cacheParams: semanticCacheParams(b),
    ...(maskingActive !== undefined ? { maskingActive } : {}),
  });

const chat = (content: string, finish = "stop", extra: Record<string, unknown> = {}) => ({
  id: "c1",
  object: "chat.completion",
  choices: [{ index: 0, message: { role: "assistant", content, ...extra }, finish_reason: finish }],
  usage: { prompt_tokens: 5, completion_tokens: 1 },
});
const claude = (stop: string, content: unknown[] = [{ type: "text", text: "Red" }]) => ({
  id: "msg_1",
  type: "message",
  role: "assistant",
  content,
  stop_reason: stop,
  usage: { input_tokens: 5, output_tokens: 1 },
});
const responses = (status: string, output: unknown[] | null = null) => ({
  id: "resp_1",
  object: "response",
  status,
  output: output ?? [
    { type: "message", role: "assistant", content: [{ type: "output_text", text: "Red" }] },
  ],
  usage: { input_tokens: 5, output_tokens: 1 },
});
const streamedChat = (content: string, extra: Record<string, unknown> = {}) => ({
  choices: [{ message: { role: "assistant", content, ...extra }, finish_reason: "stop" }],
  usage: { prompt_tokens: 5, completion_tokens: 1 },
  _streamed: true,
});

// ── Not stored (non-streamed) ──
const notStored: Array<[string, unknown]> = [
  ["Chat finish length", chat("Red is a", "length")],
  ["Chat content_filter", chat("", "content_filter")],
  ["Chat refusal text", chat("", "stop", { refusal: "I can't help with that." })],
  [
    "Chat tool_calls",
    chat("", "tool_calls", {
      tool_calls: [{ id: "t1", type: "function", function: { name: "f", arguments: "{}" } }],
    }),
  ],
  [
    "Chat legacy function_call",
    chat("", "function_call", { function_call: { name: "f", arguments: "{}" } }),
  ],
  [
    "Chat 'no longer supported' notice",
    chat("This version of Kiro is no longer supported. Please update to the latest version."),
  ],
  ["Chat retired-model notice", chat("The model you requested has been retired.")],
  ["Claude max_tokens", claude("max_tokens")],
  ["Claude refusal", claude("refusal")],
  ["Claude tool_use", claude("tool_use", [{ type: "tool_use", id: "t", name: "f", input: {} }])],
  ["Responses incomplete", responses("incomplete")],
  ["Responses failed", responses("failed")],
  [
    "Responses function_call",
    responses("completed", [{ type: "function_call", call_id: "c", name: "f", arguments: "{}" }]),
  ],
  [
    "Responses refusal part",
    responses("completed", [
      { type: "message", role: "assistant", content: [{ type: "refusal", refusal: "No." }] },
    ]),
  ],
  [
    "Gemini MAX_TOKENS",
    { candidates: [{ content: { parts: [{ text: "Re" }] }, finishReason: "MAX_TOKENS" }] },
  ],
  [
    "Gemini functionCall",
    {
      candidates: [
        { content: { parts: [{ functionCall: { name: "f", args: {} } }] }, finishReason: "STOP" },
      ],
    },
  ],
];
for (const [name, answer] of notStored) {
  const b = body(`not stored: ${name}`);
  const key = nextKey();
  storeJson(b, key, answer);
  check(`not stored: ${name}`, (await ask(b, key)) === null);
}

// ── Stored (non-streamed) ──
const longNormal = `${"Red is a primary colour. ".repeat(200)}Older models used other names.`;
const stored: Array<[string, unknown, string?]> = [
  ["Chat stop", chat("Red")],
  [
    "Chat long answer that mentions a deprecated model",
    chat(`${longNormal} The model was deprecated in one product line.`),
  ],
  ["Chat answer with an empty refusal field", chat("Red", "stop", { refusal: "" })],
  ["Claude end_turn", claude("end_turn"), "/v1/messages"],
  ["Responses completed", responses("completed"), "/v1/responses"],
];
for (const [name, answer, endpoint] of stored) {
  const b = body(`stored: ${name}`);
  const key = nextKey();
  storeJson(b, key, answer);
  const hit = await ask(b, key, endpoint ? { endpoint } : {});
  check(`stored and served: ${name}`, hit !== null && hit.status === 200);
}

// ── Streamed writes ──
{
  const b = body("stream: normal");
  const key = nextKey();
  storeStream(b, key, streamedChat("Red"), false);
  const hit = await ask(b, key);
  const parsed = hit ? JSON.parse(hit.text) : null;
  check("stream: a normal answer is stored", hit !== null);
  check(
    "stream: stored as a full chat.completion",
    parsed?.object === "chat.completion" &&
      typeof parsed?.id === "string" &&
      parsed?.model === "m" &&
      parsed?.choices?.[0]?.index === 0 &&
      parsed?._streamed === undefined,
    JSON.stringify(parsed)?.slice(0, 160)
  );
  const sse = await ask(b, key, { stream: true, endpoint: "/v1/chat/completions" });
  check("stream: a Chat client gets SSE from the hit", !!sse?.text.includes("data: "));
}
// The window the guard uses must be the one the stream summary keeps.
const windowed = appendBoundedText("x".repeat(lib.STREAM_TEXT_WINDOW_CHARS), "tail");
check(
  "stream: guard window equals the summary window",
  windowed.length === lib.STREAM_TEXT_WINDOW_CHARS,
  `${windowed.length} vs ${lib.STREAM_TEXT_WINDOW_CHARS}`
);
const streamNotStored: Array<[string, Record<string, unknown>, boolean]> = [
  [
    "text that reached the summary window",
    streamedChat("y".repeat(lib.STREAM_TEXT_WINDOW_CHARS)),
    false,
  ],
  [
    "reasoning that reached the summary window",
    streamedChat("Red", {
      reasoning_content: "r".repeat(lib.STREAM_TEXT_WINDOW_CHARS + 10),
    }),
    false,
  ],
  ["a summary marked _truncated", { ...streamedChat("Red"), _truncated: true }, false],
  [
    "a summary marked _summary_text_tail",
    { ...streamedChat("Red"), _summary_text_tail: true },
    false,
  ],
  [
    "a cut finish",
    {
      ...streamedChat("Red"),
      choices: [{ message: { role: "assistant", content: "Re" }, finish_reason: "length" }],
    },
    false,
  ],
  [
    "tool calls",
    streamedChat("", {
      tool_calls: [{ id: "t", type: "function", function: { name: "f", arguments: "{}" } }],
    }),
    false,
  ],
  [
    "a refusal notice",
    streamedChat("This version of Cursor is no longer supported, please update your client."),
    false,
  ],
  ["PII masking active", streamedChat("Mail me at someone@example.com"), true],
];
for (const [name, streamed, masking] of streamNotStored) {
  const b = body(`stream not stored: ${name}`);
  const key = nextKey();
  storeStream(b, key, streamed, masking);
  check(`stream: not stored: ${name}`, (await ask(b, key)) === null);
}
{
  // Without the flag the store reads the same feature flag the streaming pipeline uses.
  const b = body("stream: masking from the flag");
  const key = nextKey();
  const before = process.env.PII_RESPONSE_SANITIZATION;
  process.env.PII_RESPONSE_SANITIZATION = "true";
  storeStream(b, key, streamedChat("Red"));
  if (before === undefined) delete process.env.PII_RESPONSE_SANITIZATION;
  else process.env.PII_RESPONSE_SANITIZATION = before;
  check("stream: not stored while PII_RESPONSE_SANITIZATION is on", (await ask(b, key)) === null);
  const b2 = body("stream: no masking flag");
  const key2 = nextKey();
  storeStream(b2, key2, streamedChat("Red"));
  check("stream: stored while the flag is off", (await ask(b2, key2)) !== null);
}
{
  // Odd bodies never throw out of the store.
  let threw = false;
  try {
    storeStream(body("odd"), nextKey(), { choices: [null, 5, "x"], usage: null } as never, false);
    storeJson(body("odd2"), nextKey(), { choices: "nope", content: 7, output: {} });
    storeJson(body("odd3"), nextKey(), null);
  } catch {
    threw = true;
  }
  check("odd bodies do not throw", !threw);
}

// ── Replay format ──
{
  const b = body("replay: chat answer");
  const key = nextKey();
  storeJson(b, key, chat("Red"));
  check(
    "replay: Chat JSON to a Chat client",
    (await ask(b, key, { endpoint: "/v1/chat/completions" })) !== null
  );
  check(
    "replay: Chat answer not served to a Claude client",
    (await ask(b, key, { endpoint: "/v1/messages" })) === null
  );
  check(
    "replay: Chat answer not served as SSE to a Claude client",
    (await ask(b, key, { stream: true, endpoint: "/v1/messages" })) === null
  );
  check(
    "replay: Chat answer not served to a Responses client",
    (await ask(b, key, { endpoint: "/v1/responses" })) === null
  );
  check(
    "replay: Chat answer not served as SSE to a Responses client",
    (await ask(b, key, { stream: true, endpoint: "/v1/responses" })) === null
  );
  check(
    "replay: an explicit client format wins",
    (await ask(b, key, { clientResponseFormat: "claude" })) === null
  );
}
{
  const b = body("replay: claude answer");
  const key = nextKey();
  storeJson(b, key, claude("end_turn"));
  check(
    "replay: Claude JSON to a Claude client",
    (await ask(b, key, { endpoint: "/v1/messages" })) !== null
  );
  check(
    "replay: Claude answer never as SSE (would be Chat SSE)",
    (await ask(b, key, { stream: true, endpoint: "/v1/messages" })) === null
  );
  check(
    "replay: Claude answer not served to a Chat client",
    (await ask(b, key, { endpoint: "/v1/chat/completions" })) === null
  );
}
{
  const b = body("replay: responses answer");
  const key = nextKey();
  storeJson(b, key, responses("completed"));
  check(
    "replay: Responses JSON to a Responses client",
    (await ask(b, key, { endpoint: "/v1/responses" })) !== null
  );
  check(
    "replay: Responses answer not served to a Chat client",
    (await ask(b, key, { endpoint: "/v1/chat/completions" })) === null
  );
}
{
  // A declined entry counts as a miss, a served one as a hit.
  const b = body("replay: counters");
  const key = nextKey();
  storeJson(b, key, chat("Red"));
  const s0 = lib.getCacheStats();
  await ask(b, key, { endpoint: "/v1/messages" });
  const s1 = lib.getCacheStats();
  await ask(b, key, { endpoint: "/v1/chat/completions" });
  const s2 = lib.getCacheStats();
  check(
    "counters: a declined entry is a miss, a served one a hit",
    s1.misses === s0.misses + 1 && s1.hits === s0.hits && s2.hits === s1.hits + 1,
    `${JSON.stringify(s0)} ${JSON.stringify(s1)} ${JSON.stringify(s2)}`
  );
}

// ── Cost saved ──
{
  const b = body("cost: known");
  const key = nextKey();
  storeJson(b, key, claude("end_turn"), 0.0123);
  const hit = await ask(b, key, { endpoint: "/v1/messages" });
  const saved = hit?.headers.get("x-trouteai-cost-saved");
  check(
    "cost: the stored original cost is the saving",
    saved !== null && Math.abs(Number(saved) - 0.0123) < 1e-9,
    String(saved)
  );
  check(
    "cost: the hit itself costs 0",
    Number(hit?.headers.get("x-trouteai-response-cost") ?? "0") === 0
  );
  const entryKey = lib.generateSignature(
    "m",
    [{ role: "user", content: "cost: known" }],
    0,
    undefined,
    key
  );
  const entry = lib.getCachedResponseEntry(entryKey, false);
  check(
    "cost: the entry carries the cost",
    entry?.originalCostUsd === 0.0123,
    JSON.stringify(entry?.originalCostUsd)
  );
}
{
  const b = body("cost: bad values");
  const key = nextKey();
  storeJson(b, key, chat("Red"), Number.NaN);
  const sig = lib.generateSignature(
    "m",
    [{ role: "user", content: "cost: bad values" }],
    0,
    undefined,
    key
  );
  check(
    "cost: NaN is stored as unknown",
    lib.getCachedResponseEntry(sig, false)?.originalCostUsd === null
  );
  storeJson(b, key, chat("Red"), -1);
  check(
    "cost: a negative cost is stored as unknown",
    lib.getCachedResponseEntry(sig, false)?.originalCostUsd === null
  );
}
{
  // SQLite tier keeps the column (migration 137) and the cost survives a memory clear.
  const { getDbInstance } = await import("../../src/lib/db/core.ts");
  const db = getDbInstance();
  const cols = (
    db.prepare("PRAGMA table_info(semantic_cache)").all() as Array<{ name: string }>
  ).map((c) => c.name);
  check("migration: semantic_cache has original_cost_usd", cols.includes("original_cost_usd"));
  const sig = "sqlite-tier-cost";
  lib.setCachedResponse(sig, "m", chat("Red"), 6, undefined, 0.5);
  const row = db
    .prepare("SELECT original_cost_usd FROM semantic_cache WHERE signature = ?")
    .get(sig) as { original_cost_usd: number } | undefined;
  check(
    "migration: the cost is written to SQLite",
    row?.original_cost_usd === 0.5,
    JSON.stringify(row)
  );
}

// ── Guards are cheap ──
{
  const big = chat("word ".repeat(40_000));
  const t0 = performance.now();
  for (let i = 0; i < 200; i++) {
    lib.isTruncatedCompletion(big);
    lib.responseCarriesToolCalls(big);
    lib.isRefusalOrUnavailableCompletion(big);
  }
  const perCall = (performance.now() - t0) / 200;
  const notice = chat("x ".repeat(990));
  const t1 = performance.now();
  for (let i = 0; i < 2000; i++) lib.isRefusalOrUnavailableCompletion(notice);
  const perShort = (performance.now() - t1) / 2000;
  check(`perf: guards on a 200 KB answer ${perCall.toFixed(3)} ms`, perCall < 5);
  check(`perf: notice scan on a 2 KB answer ${perShort.toFixed(4)} ms`, perShort < 1);
  // Bounded gaps: a hostile short text with many trigger words stays fast.
  const hostile = chat("no longer supported ".repeat(100).slice(0, 1990));
  const t2 = performance.now();
  for (let i = 0; i < 500; i++) lib.isRefusalOrUnavailableCompletion(hostile);
  const perHostile = (performance.now() - t2) / 500;
  check(`perf: notice scan on trigger-word text ${perHostile.toFixed(4)} ms`, perHostile < 2);
}

console.log(failed === 0 ? "PASS  check-cache-store-guards" : `FAIL  ${failed} case(s)`);
process.exit(failed === 0 ? 0 : 1);
