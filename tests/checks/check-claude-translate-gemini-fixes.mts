// Gemini and Responses fixes:
// - a Claude -> Gemini request merges two contents of one role in a row (claude-to-gemini.ts);
// - a tool message whose content is all text parts reaches Gemini as one text result
//   (openai-to-gemini.ts joinToolTextParts);
// - Gemini tool declarations with only parametersJsonSchema keep their schema on every
//   Gemini -> OpenAI reader (helpers/geminiFunctionParameters.ts);
// - a Responses request to a strict non-OpenAI Chat upstream drops conversation_id
//   (openai-responses.ts);
// - a Gemini stream: usage snapshots carried across chunks (usage-only tails, thoughts once),
//   the upstream's [DONE] closes the turn, a cut stream is flagged (response/gemini-to-openai.ts),
//   both only when the stream tracks the [DONE] line (state.doneMarkerSeen false or true); a
//   stream that does not track it ends as before, for Responses and Chat Completions clients.
// No network. Run from the repository root:
//   DATA_DIR=$(mktemp -d) npx tsx --tsconfig tsconfig.json tests/checks/check-claude-translate-gemini-fixes.mts
for (const level of ["log", "info", "debug", "warn"] as const) console[level] = () => {};
const { claudeToGeminiRequest } =
  await import("../../open-sse/translator/request/claude-to-gemini.ts");
const { openaiToGeminiRequest, joinToolTextParts } =
  await import("../../open-sse/translator/request/openai-to-gemini.ts");
const { geminiToOpenAIRequest } =
  await import("../../open-sse/translator/request/gemini-to-openai.ts");
const { antigravityToOpenAIRequest } =
  await import("../../open-sse/translator/request/antigravity-to-openai.ts");
const { geminiFunctionParameters } =
  await import("../../open-sse/translator/helpers/geminiFunctionParameters.ts");
const { convertGeminiToInternal } =
  await import("../../src/app/api/v1beta/models/[...path]/convertGeminiToInternal.ts");
const { openaiResponsesToOpenAIRequest } =
  await import("../../open-sse/translator/request/openai-responses.ts");
const { geminiToOpenAIResponse, recordGeminiUsage, flagTruncatedGeminiStream } =
  await import("../../open-sse/translator/response/gemini-to-openai.ts");
const { translateResponse, initState, initTranslators } =
  await import("../../open-sse/translator/index.ts");
const { FORMATS } = await import("../../open-sse/translator/formats.ts");
await initTranslators();

let failed = 0;
const check = (name: string, ok: boolean, detail = "") => {
  if (!ok) failed++;
  process.stdout.write(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}\n`);
};
const json = (v: unknown) => JSON.stringify(v);

// ── Claude -> Gemini: one content per role run ───────────────────────────────
{
  const out = claudeToGeminiRequest(
    "gemini-2.5-pro",
    {
      max_tokens: 100,
      messages: [
        { role: "user", content: "first" },
        { role: "user", content: [{ type: "text", text: "second" }] },
        { role: "assistant", content: "a" },
        { role: "assistant", content: "b" },
        { role: "user", content: "third" },
      ],
    },
    false
  ) as any;
  const roles = out.contents.map((c: any) => c.role);
  check(
    "consecutive same-role turns become one content",
    json(roles) === json(["user", "model", "user"]),
    json(roles)
  );
  check(
    "the merged content keeps every part in order",
    json(out.contents[0].parts.map((p: any) => p.text)) === json(["first", "second"]) &&
      json(out.contents[1].parts.map((p: any) => p.text)) === json(["a", "b"]),
    json(out.contents)
  );
}
{
  const body = {
    max_tokens: 100,
    messages: [
      { role: "user", content: "x" },
      { role: "user", content: "y" },
    ],
  };
  const before = json(body);
  claudeToGeminiRequest("gemini-2.5-pro", body, false);
  check("the client's body is not changed", json(body) === before);
}

// ── OpenAI -> Gemini tool text parts ─────────────────────────────────────────
const toolResult = (toolContent: unknown) => {
  const out = openaiToGeminiRequest(
    "gemini-2.5-pro",
    {
      messages: [
        { role: "user", content: "list files" },
        {
          role: "assistant",
          content: null,
          tool_calls: [
            { id: "call_1", type: "function", function: { name: "ls", arguments: "{}" } },
          ],
        },
        { role: "tool", tool_call_id: "call_1", content: toolContent },
      ],
    },
    false
  ) as any;
  const part = out.contents.flatMap((c: any) => c.parts).find((p: any) => p.functionResponse);
  return part?.functionResponse?.response?.result;
};
{
  const r = toolResult([
    { type: "text", text: "line one" },
    { type: "text", text: "line two" },
  ]);
  // response.result is the joined text itself (no second { result } wrapper).
  check("text parts are one string result", json(r) === json("line one\nline two"), json(r));
  check(
    "a plain string result is unchanged",
    json(toolResult("line one\nline two")) === json(r),
    json(toolResult("line one\nline two"))
  );
  check(
    "an array with another part stays as it is",
    joinToolTextParts([
      { type: "text", text: "a" },
      { type: "image_url", image_url: { url: "u" } },
    ]).length === 2
  );
  check("an empty array stays", Array.isArray(joinToolTextParts([])));
  check(
    "a null part keeps the array",
    Array.isArray(joinToolTextParts([null, { type: "text", text: "a" }]))
  );
}

// ── parametersJsonSchema ─────────────────────────────────────────────────────
const jsonSchema = {
  type: "object",
  properties: { path: { type: "string" }, opts: { anyOf: [{ type: "string" }, { type: "null" }] } },
  required: ["path"],
  $defs: { x: { type: "string" } },
};
const geminiBody = {
  contents: [{ role: "user", parts: [{ text: "read it" }] }],
  tools: [
    {
      functionDeclarations: [
        { name: "read", description: "Read", parametersJsonSchema: jsonSchema },
      ],
    },
  ],
};
{
  const out = geminiToOpenAIRequest("gemini-2.5-pro", structuredClone(geminiBody), false) as any;
  const params = out.tools?.[0]?.function?.parameters;
  check(
    "gemini-to-openai keeps parametersJsonSchema",
    params?.properties?.path?.type === "string" && params?.required?.[0] === "path",
    json(params)
  );
}
{
  const out = antigravityToOpenAIRequest(
    "gemini-2.5-pro",
    { request: structuredClone(geminiBody), model: "gemini-2.5-pro", userAgent: "antigravity" },
    false
  ) as any;
  const params = out.tools?.[0]?.function?.parameters;
  check(
    "antigravity-to-openai keeps parametersJsonSchema",
    params?.properties?.path?.type === "string",
    json(params)
  );
}
{
  const out = convertGeminiToInternal(
    structuredClone(geminiBody) as any,
    "gemini-2.5-pro",
    false
  ) as any;
  const params = out.tools?.[0]?.function?.parameters;
  check(
    "v1beta convertGeminiToInternal keeps parametersJsonSchema",
    params?.properties?.path?.type === "string",
    json(params)
  );
}
check(
  "parameters wins when both are present",
  json(
    geminiFunctionParameters({ parameters: { type: "object" }, parametersJsonSchema: jsonSchema })
  ) === json({ type: "object" })
);
check(
  "a declaration with neither gives undefined",
  geminiFunctionParameters({ name: "x" }) === undefined
);
check("a null declaration gives undefined", geminiFunctionParameters(null) === undefined);
check(
  "parametersJsonSchema is returned as the same object",
  geminiFunctionParameters({ parametersJsonSchema: jsonSchema }) === jsonSchema
);

// ── conversation_id ──────────────────────────────────────────────────────────
const responsesBody = () => ({
  model: "m",
  input: "hi",
  conversation_id: "conv_1",
  prompt_cache_key: "k",
});
const toChat = (provider: string) =>
  openaiResponsesToOpenAIRequest("m", responsesBody(), false, { provider }) as any;
check(
  "a strict upstream does not get conversation_id",
  toChat("nvidia").conversation_id === undefined
);
check("openai keeps conversation_id", toChat("openai").conversation_id === "conv_1");
check("codex keeps conversation_id", toChat("codex").conversation_id === "conv_1");
check(
  "cursor keeps conversation_id (its conversation)",
  toChat("cursor").conversation_id === "conv_1"
);
check(
  "prompt_cache_key handling unchanged",
  toChat("nvidia").prompt_cache_key === undefined && toChat("openai").prompt_cache_key === "k"
);

// ── Gemini stream usage, [DONE] and cut streams ──────────────────────────────
const gchunk = (extra: Record<string, unknown>) => ({
  responseId: "r1",
  modelVersion: "gemini-2.5-pro",
  ...extra,
});
const textCandidate = (text: string, finishReason?: string) => ({
  candidates: [
    { content: { role: "model", parts: [{ text }] }, ...(finishReason ? { finishReason } : {}) },
  ],
});
{
  const state: any = { toolCalls: new Map() };
  geminiToOpenAIResponse(
    gchunk({
      ...textCandidate("Hel"),
      usageMetadata: { promptTokenCount: 10, thoughtsTokenCount: 4, cachedContentTokenCount: 6 },
    }),
    state
  );
  geminiToOpenAIResponse(
    gchunk({
      ...textCandidate("lo"),
      usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 3 },
    }),
    state
  );
  const usageCarried = state.usage;
  check(
    "a later snapshot keeps the thoughts and the cached count it omits",
    usageCarried.completion_tokens === 7 &&
      usageCarried.completion_tokens_details?.reasoning_tokens === 4 &&
      usageCarried.prompt_tokens_details?.cached_tokens === 6 &&
      usageCarried.total_tokens === 17,
    json(usageCarried)
  );
  const fin = geminiToOpenAIResponse(gchunk(textCandidate("", "STOP")), state) as any[];
  geminiToOpenAIResponse(
    gchunk({
      usageMetadata: {
        promptTokenCount: 10,
        candidatesTokenCount: 5,
        thoughtsTokenCount: 4,
        totalTokenCount: 19,
      },
    }),
    state
  );
  check(
    "a usage-only tail chunk updates the counts",
    state.usage.completion_tokens === 9 && state.usage.total_tokens === 19,
    json(state.usage)
  );
  check(
    "a finished stream has a finish chunk",
    fin?.some((c) => c.choices?.[0]?.finish_reason === "stop")
  );
  geminiToOpenAIResponse(null, state);
  check(
    "a finished stream is not flagged at the end",
    state.upstreamError === undefined,
    json(state.upstreamError)
  );
}

// The native v1beta route: a generated id never repeats an id the client already set itself.
{
  const out = convertGeminiToInternal(
    {
      contents: [
        { role: "user", parts: [{ text: "go" }] },
        { role: "model", parts: [{ functionCall: { name: "f", args: {} } }] },
        { role: "user", parts: [{ functionResponse: { name: "f", response: { ok: 1 } } }] },
        { role: "model", parts: [{ functionCall: { id: "call_gemini_0", name: "g", args: {} } }] },
        {
          role: "user",
          parts: [{ functionResponse: { id: "call_gemini_0", name: "g", response: { ok: 2 } } }],
        },
      ],
    } as any,
    "gemini-2.5-pro",
    false
  ) as any;
  const callIds = out.messages.flatMap((m: any) => (m.tool_calls || []).map((c: any) => c.id));
  const resultIds = out.messages
    .filter((m: any) => m.role === "tool")
    .map((m: any) => m.tool_call_id);
  check(
    "v1beta: a generated call id skips the client's own ids, results stay paired",
    callIds.length === 2 &&
      new Set(callIds).size === 2 &&
      callIds[1] === "call_gemini_0" &&
      json(resultIds) === json(callIds),
    json({ callIds, resultIds })
  );
}
{
  const state: any = { toolCalls: new Map(), doneMarkerSeen: false };
  geminiToOpenAIResponse(gchunk(textCandidate("partial")), state);
  geminiToOpenAIResponse(null, state);
  check(
    "a stream cut before finishReason is flagged stream_early_eof",
    state.upstreamError?.code === "stream_early_eof" && state.upstreamError.status === 502,
    json(state.upstreamError)
  );
}
{
  const state: any = { toolCalls: new Map() };
  geminiToOpenAIResponse(gchunk(textCandidate("all")), state);
  state.doneMarkerSeen = true;
  const out = geminiToOpenAIResponse(null, state) as any[];
  check(
    "the upstream's [DONE] closes the turn with stop, no error",
    out?.[0]?.choices?.[0]?.finish_reason === "stop" && state.upstreamError === undefined,
    json(out)
  );
  check("a second flush adds nothing", geminiToOpenAIResponse(null, state) === null);
}
{
  const state: any = { toolCalls: new Map(), doneMarkerSeen: false };
  geminiToOpenAIResponse(null, state);
  check("a stream that never started is not flagged", state.upstreamError === undefined);
}
{
  const state: any = { toolCalls: new Map(), doneMarkerSeen: false };
  geminiToOpenAIResponse(gchunk({ promptFeedback: { blockReason: "SAFETY" } }), state);
  flagTruncatedGeminiStream(state);
  check(
    "a blocked prompt is a finished answer, not a cut",
    state.upstreamError === undefined && state.finishReason === "content_filter",
    json(state)
  );
}
{
  const state: any = { toolCalls: new Map(), doneMarkerSeen: false };
  geminiToOpenAIResponse(gchunk(textCandidate("x")), state);
  geminiToOpenAIResponse(
    gchunk({ error: { code: 503, message: "busy", status: "UNAVAILABLE" } }),
    state
  );
  flagTruncatedGeminiStream(state);
  check(
    "a mid-stream error keeps its own status",
    state.upstreamError?.status === 503,
    json(state.upstreamError)
  );
}
{
  const state: any = {};
  recordGeminiUsage(
    {
      promptTokenCount: 5,
      cachedContentTokenCount: 9,
      candidatesTokenCount: -1,
      totalTokenCount: "x",
    },
    state
  );
  check(
    "a cached count above the prompt and bad counts are ignored",
    state.usage.prompt_tokens_details === undefined &&
      state.usage.completion_tokens === 0 &&
      state.usage.total_tokens === 5,
    json(state.usage)
  );
  recordGeminiUsage({ promptTokenCount: 5, cachedContentTokenCount: 0 }, state);
  check(
    "a cached count of 0 is not reported",
    state.usage.prompt_tokens_details === undefined,
    json(state.usage)
  );
}

// ── The end of a Gemini stream, through translateResponse ─────────────────────
// What a client sees at the final flush, for each way stream.ts may track the [DONE] line:
// "untracked" (doneMarkerSeen never written), "no-done" (tracked, the upstream sent no
// [DONE]) and "done" (tracked, it sent one). Only a tracked stream with no [DONE] and no
// finishReason is a cut; everything else ends normally. A Responses client gets a cut as the
// Responses API's response.failed event, a normal end as response.completed.
{
  const modes = ["untracked", "no-done", "done"] as const;
  const wrap = (target: string, body: Record<string, unknown>) =>
    target === FORMATS.ANTIGRAVITY ? { response: body } : body;
  const endStream = (target: string, client: string, mode: string, finish?: string) => {
    const state: any = initState(client);
    if (mode !== "untracked") state.doneMarkerSeen = false;
    const out: any[] = [];
    out.push(
      ...translateResponse(target, client, wrap(target, gchunk(textCandidate("one "))), state)
    );
    out.push(
      ...translateResponse(
        target,
        client,
        wrap(target, gchunk(textCandidate("two", finish))),
        state
      )
    );
    if (mode === "done") state.doneMarkerSeen = true;
    out.push(...translateResponse(target, client, null, state));
    return { state, out };
  };
  for (const target of [FORMATS.GEMINI, FORMATS.ANTIGRAVITY]) {
    for (const mode of modes) {
      for (const finish of [undefined, "STOP"]) {
        const cut = mode === "no-done" && !finish;
        const label = `${target}, ${mode}, ${finish ? "finishReason STOP" : "no finishReason"}`;

        const responses = endStream(target, FORMATS.OPENAI_RESPONSES, mode, finish);
        const terminals = responses.out.filter(
          (e) => e?.event === "response.completed" || e?.event === "response.failed"
        );
        const response = terminals[0]?.data?.response;
        const want = cut ? "response.failed" : "response.completed";
        check(
          `Responses client (${label}): one ${want}, ${cut ? "failed 502" : "completed"}`,
          terminals.length === 1 &&
            terminals[0].event === want &&
            (cut
              ? response?.status === "failed" && response?.error?.code === "502"
              : response?.status === "completed" && response?.error === null),
          json({ events: terminals.map((e) => e.event), status: response?.status, error: response?.error })
        );

        const chat = endStream(target, FORMATS.OPENAI, mode, finish);
        const finishes = chat.out
          .map((c) => c?.choices?.[0]?.finish_reason)
          .filter((f) => typeof f === "string");
        check(
          `Chat client (${label}): ${cut ? "stream_early_eof, no finish" : "no error"}`,
          cut
            ? chat.state.upstreamError?.code === "stream_early_eof" && finishes.length === 0
            : chat.state.upstreamError === undefined &&
                finishes.length === (finish || mode === "done" ? 1 : 0) &&
                (finishes.length === 0 || finishes[0] === "stop"),
          json({ error: chat.state.upstreamError, finishes })
        );
      }
    }
  }
}

process.stdout.write(failed === 0 ? "PASS  all Gemini fix checks\n" : `FAIL  ${failed} check(s)\n`);
process.exit(failed === 0 ? 0 : 1);
