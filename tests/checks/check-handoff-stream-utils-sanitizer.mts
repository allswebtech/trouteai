// Response cleanup outside the stream.ts translate loop:
//  - the OpenAI passthrough (sanitizeStreamingChunk) folds typed text/thinking part arrays and
//    numeric delta.content into strings, in every choice, and the client gets the folded line;
//  - the non-streamed Chat sanitizer folds a message's text/thinking part array into content and
//    reasoning_content without touching the provider body, and keeps image parts as they are;
//  - every answer-side zero-width strip removes the obfuscation joiner between ASCII letters and
//    ZWSP/BOM, and keeps the joiners of emoji sequences and the Persian half-space (sanitizer,
//    textual tool calls, the Gemini SSE parser, the non-streamed Gemini translation).
// Fake data only; no network.
//   sh tests/checks/run.sh check-handoff-stream-utils-sanitizer.mts
for (const level of ["log", "info", "debug", "warn", "error"] as const) console[level] = () => {};
const { sanitizeStreamingChunk, sanitizeOpenAIResponse } =
  await import("../../open-sse/handlers/responseSanitizer.ts");
const { createSSEStream } = await import("../../open-sse/utils/stream.ts");
const { parseTextualToolCallCandidate, stripZeroWidth } =
  await import("../../open-sse/utils/textualToolCall.ts");
const { parseSSEToGeminiResponse } =
  await import("../../open-sse/handlers/sseParser/geminiResponse.ts");
const { translateNonStreamingResponse } =
  await import("../../open-sse/handlers/responseTranslator.ts");
const { initTranslators } = await import("../../open-sse/translator/index.ts");
initTranslators();

let failed = 0;
const check = (name: string, ok: boolean, detail = "") => {
  if (!ok) failed++;
  process.stdout.write(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}\n`);
};
type Row = Record<string, any>;
const ZWJ = "‍";
const ZWNJ = "‌";
const ZWSP = "​";
const FAMILY = `👨${ZWJ}👩${ZWJ}👧`;
const PERSIAN = `می${ZWNJ}روم`;
const OBFUSCATED = `c${ZWJ}ursor`;

// ── streamed chunks ─────────────────────────────────────────────────────────────────────
{
  const out = sanitizeStreamingChunk({
    id: "chatcmpl-1",
    object: "chat.completion.chunk",
    choices: [
      {
        index: 0,
        delta: {
          content: [
            { type: "thinking", thinking: [{ type: "text", text: "plan" }] },
            { type: "text", text: "Hi" },
          ],
        },
        finish_reason: null,
      },
      { index: 1, delta: { content: 7 }, finish_reason: null },
    ],
  }) as Row;
  check(
    "a part array becomes content + reasoning_content",
    out.choices[0].delta.content === "Hi" && out.choices[0].delta.reasoning_content === "plan",
    JSON.stringify(out.choices[0].delta)
  );
  check(
    "a numeric content in another choice becomes its string",
    out.choices[1].delta.content === "7",
    JSON.stringify(out.choices[1].delta)
  );
  const zw = sanitizeStreamingChunk({
    choices: [{ index: 0, delta: { content: `${OBFUSCATED} ${FAMILY} ${PERSIAN}${ZWSP}` } }],
  }) as Row;
  check(
    "streamed content: obfuscation joiner and ZWSP go, emoji and Persian joiners stay",
    zw.choices[0].delta.content === `cursor ${FAMILY} ${PERSIAN}`,
    JSON.stringify(zw.choices[0].delta.content)
  );
  const claudeDelta = sanitizeStreamingChunk({
    type: "content_block_delta",
    delta: { type: "text_delta", text: `${FAMILY}${OBFUSCATED}` },
  }) as Row;
  check(
    "Anthropic text delta: emoji joiners stay, obfuscation joiner goes",
    claudeDelta.delta.text === `${FAMILY}cursor`,
    JSON.stringify(claudeDelta.delta.text)
  );
  const args = sanitizeStreamingChunk({
    choices: [
      {
        index: 0,
        delta: {
          tool_calls: [
            { index: 0, id: "c1", function: { name: "s", arguments: `{"q":"${FAMILY}"}` } },
          ],
        },
      },
    ],
  }) as Row;
  check(
    "streamed tool arguments keep an emoji sequence",
    args.choices[0].delta.tool_calls[0].function.arguments === `{"q":"${FAMILY}"}`
  );
}

// ── the OpenAI passthrough end to end ───────────────────────────────────────────────────
{
  const chunk = (choices: unknown[]) => ({
    id: "chatcmpl-fake1",
    object: "chat.completion.chunk",
    model: "fake-model",
    choices,
  });
  const sse = [
    chunk([{ index: 0, delta: { role: "assistant", content: [{ type: "text", text: "Hel" }] } }]),
    chunk([{ index: 0, delta: { content: 4 } }]),
    chunk([{ index: 0, delta: {}, finish_reason: "stop" }]),
  ]
    .map((c) => `data: ${JSON.stringify(c)}\n\n`)
    .join("");
  const out = new Response(sse).body!.pipeThrough(
    createSSEStream({
      mode: "passthrough",
      sourceFormat: "openai",
      targetFormat: "openai",
      clientResponseFormat: "openai",
      provider: "openai-compatible-fake",
      model: "fake-model",
      body: { messages: [{ role: "user", content: "hi" }] },
    }) as never
  );
  const text = await new Response(out).text();
  const contents = text
    .split("\n")
    .filter((l) => l.startsWith("data: {"))
    .map((l) => JSON.parse(l.slice(6)).choices?.[0]?.delta?.content)
    .filter((c) => c !== undefined);
  check(
    "passthrough client gets string content, never the raw array or number",
    JSON.stringify(contents) === JSON.stringify(["Hel", "4"]),
    JSON.stringify(contents)
  );
}

// ── non-streamed Chat answer ────────────────────────────────────────────────────────────
{
  const parts = [
    { type: "thinking", thinking: [{ type: "text", text: "why" }] },
    { type: "text", text: "Answer" },
  ];
  const body = {
    id: "chatcmpl-2",
    object: "chat.completion",
    model: "m",
    choices: [{ index: 0, message: { role: "assistant", content: parts }, finish_reason: "stop" }],
  };
  const before = JSON.stringify(body);
  const out = sanitizeOpenAIResponse(body) as Row;
  check(
    "a part array becomes content + reasoning_content",
    out.choices[0].message.content === "Answer" &&
      out.choices[0].message.reasoning_content === "why",
    JSON.stringify(out.choices[0].message)
  );
  check("the provider body is not changed", JSON.stringify(body) === before);
  const stripped = sanitizeOpenAIResponse(JSON.parse(before), { stripReasoning: true }) as Row;
  check(
    "stripReasoning also drops the folded thinking",
    stripped.choices[0].message.content === "Answer" &&
      stripped.choices[0].message.reasoning_content === undefined,
    JSON.stringify(stripped.choices[0].message)
  );
  const image = [
    { type: "text", text: "see" },
    { type: "image_url", image_url: { url: "data:image/png;base64,AA" } },
  ];
  const withImage = sanitizeOpenAIResponse({
    choices: [{ index: 0, message: { role: "assistant", content: image } }],
  }) as Row;
  check(
    "an array with an image part stays an array",
    Array.isArray(withImage.choices[0].message.content) &&
      withImage.choices[0].message.content.length === 2
  );
  const onlyThinking = sanitizeOpenAIResponse({
    choices: [
      {
        index: 0,
        message: { role: "assistant", content: [{ type: "thinking", thinking: "t" }] },
      },
    ],
  }) as Row;
  check(
    "thinking only: content null, reasoning kept",
    onlyThinking.choices[0].message.content === null &&
      onlyThinking.choices[0].message.reasoning_content === "t",
    JSON.stringify(onlyThinking.choices[0].message)
  );
  const toolArgs = sanitizeOpenAIResponse({
    choices: [
      {
        index: 0,
        message: {
          role: "assistant",
          content: null,
          tool_calls: [
            {
              id: "c1",
              type: "function",
              function: { name: "s", arguments: `{"q":"${OBFUSCATED} ${FAMILY}"}` },
            },
          ],
        },
      },
    ],
  }) as Row;
  check(
    "non-streamed tool arguments: obfuscation joiner goes, emoji stays",
    toolArgs.choices[0].message.tool_calls[0].function.arguments === `{"q":"cursor ${FAMILY}"}`,
    toolArgs.choices[0].message.tool_calls[0].function.arguments
  );
}

// ── textual tool calls and Gemini ───────────────────────────────────────────────────────
{
  const call = `[Tool call: search]\nArguments: {"q":"${FAMILY} ${OBFUSCATED} ${PERSIAN}"}`;
  const parsed = parseTextualToolCallCandidate(call) as Row;
  check(
    "textual tool call arguments keep emoji and Persian joiners",
    parsed?.kind === "complete" && parsed.args.q === `${FAMILY} cursor ${PERSIAN}`,
    JSON.stringify(parsed)
  );
  check(
    "stripZeroWidth on nested values",
    JSON.stringify(stripZeroWidth({ a: [`${FAMILY}${ZWSP}`, OBFUSCATED] })) ===
      JSON.stringify({ a: [FAMILY, "cursor"] })
  );
  check(
    "a ZWJ between ASCII letters inside the marker is still a marker",
    (parseTextualToolCallCandidate(`[T${ZWJ}ool call: s]\nArguments: {"a":1}`) as Row)?.kind ===
      "complete"
  );

  const geminiChunk = {
    candidates: [
      {
        content: { role: "model", parts: [{ text: `${FAMILY} ${OBFUSCATED}` }] },
        finishReason: "STOP",
      },
    ],
  };
  const sse = parseSSEToGeminiResponse(
    `data: ${JSON.stringify({ response: geminiChunk })}\n\n`,
    "gemini-x"
  );
  check(
    "Gemini SSE parser: answer text keeps emoji joiners",
    JSON.stringify(sse ?? null).includes(FAMILY),
    JSON.stringify(sse ?? null).slice(0, 200)
  );
  const geminiCall = {
    candidates: [
      {
        content: { role: "model", parts: [{ text: call }] },
        finishReason: "STOP",
      },
    ],
  };
  const sseCall = parseSSEToGeminiResponse(
    `data: ${JSON.stringify({ response: geminiCall })}\n\n`,
    "gemini-x"
  );
  const sseArgs = JSON.stringify(sseCall ?? null);
  check(
    "Gemini SSE parser: textual tool call arguments keep emoji, lose the obfuscation joiner",
    sseArgs.includes(FAMILY) && sseArgs.includes("cursor") && !sseArgs.includes(OBFUSCATED),
    sseArgs.slice(0, 300)
  );
  const translated = translateNonStreamingResponse(geminiCall, "gemini", "openai") as Row;
  const fn = translated?.choices?.[0]?.message?.tool_calls?.[0]?.function;
  check(
    "non-streamed Gemini translation: textual tool call keeps emoji, loses the obfuscation joiner",
    fn?.name === "search" && JSON.parse(fn.arguments).q === `${FAMILY} cursor ${PERSIAN}`,
    JSON.stringify(fn ?? null)
  );
}

process.stdout.write(failed ? `\n${failed} FAILED\n` : "\nall passed\n");
process.exit(failed ? 1 : 0);
