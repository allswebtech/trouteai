// Buffered answers and their usage after the 1.2.0 merge: a cut stream withholds half-written
// tool calls and is marked cut, Kiro's reasoning fields (signature, redacted reasoning, a block
// end) and the stop sequence survive the chat parser for each choice, MiniMax M3 reasoning tags
// are parsed on the direct tiers too, the textual tool call is found in one pass with the text
// before it, the cache-read figure keeps a reported 0, and a Responses usage adds the cache
// writes the Chat usage left out of its prompt exactly once. In-process, no network.
// Run from the repository root:
//   DATA_DIR=$(mktemp -d) npx tsx --tsconfig tsconfig.json tests/checks/check-handlers-buffered-answers.mts
process.on("warning", () => {});
for (const k of ["log", "info", "warn", "debug", "error"] as const) console[k] = () => {};
const write = (line: string) => process.stdout.write(line + "\n");
let failed = 0;
const check = (name: string, ok: boolean, detail = "") => {
  if (!ok) failed++;
  write(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`);
};

const sse = (...frames: unknown[]) =>
  frames.map((f) => (typeof f === "string" ? f : `data: ${JSON.stringify(f)}`)).join("\n\n") +
  "\n\n";

const { parseSSEToOpenAIResponse, parseSSEToClaudeResponse, parseSSEToResponsesOutput } =
  await import("../../open-sse/handlers/sseParser.ts");
const {
  isTruncatedStreamBody,
  markTruncatedStreamBody,
  isCompleteToolCallArguments,
  withholdCutToolCalls,
} = await import("../../open-sse/handlers/sseParser/truncation.ts");

// ── truncation helpers ──────────────────────────────────────────────────────────────────
check("empty arguments are complete only when the upstream closed the call",
  isCompleteToolCallArguments("", true) && !isCompleteToolCallArguments("", false));
check("a JSON object is complete, a cut one or an array is not",
  isCompleteToolCallArguments('{"a":1}') &&
    !isCompleteToolCallArguments('{"a":') &&
    !isCompleteToolCallArguments("[1]") &&
    !isCompleteToolCallArguments(null));
check("one cut call withholds every call",
  withholdCutToolCalls(true, ["a", "b"], (x) => x === "a").length === 0);
check("a finished stream keeps every call",
  withholdCutToolCalls(false, ["a", "b"], () => false).length === 2);
const tagged = markTruncatedStreamBody({ x: 1 });
check("the cut mark stays off the serialized body",
  isTruncatedStreamBody(tagged) && JSON.stringify(tagged) === '{"x":1}');
check("cut: false leaves a body untagged", !isTruncatedStreamBody(markTruncatedStreamBody({}, false)));
check("a non-object is never tagged", !isTruncatedStreamBody(markTruncatedStreamBody("s")));

// ── Chat parser ─────────────────────────────────────────────────────────────────────────
const cutChat = parseSSEToOpenAIResponse(
  sse(
    { id: "c1", model: "m", choices: [{ index: 0, delta: { content: "Hello" } }] },
    {
      id: "c1",
      choices: [
        {
          index: 0,
          delta: { tool_calls: [{ index: 0, id: "t1", function: { name: "f", arguments: '{"a":' } }] },
        },
      ],
    }
  ),
  "m"
) as any;
check("a cut chat stream ends with length", cutChat?.choices?.[0]?.finish_reason === "length");
check("a cut chat stream withholds its half-written call", !cutChat?.choices?.[0]?.message?.tool_calls);
check("a cut chat stream is marked cut", isTruncatedStreamBody(cutChat));

const kiro = parseSSEToOpenAIResponse(
  sse(
    { id: "k", choices: [{ index: 0, delta: { reasoning_content: "first try" } }] },
    { id: "k", choices: [{ index: 0, delta: { reasoning_block_end: true } }] },
    { id: "k", choices: [{ index: 0, delta: { reasoning_content: "thinking" } }] },
    { id: "k", choices: [{ index: 0, delta: { reasoning_signature: "sig-1" } }] },
    { id: "k", choices: [{ index: 0, delta: { reasoning_redacted: "opaque" } }] },
    { id: "k", choices: [{ index: 0, delta: { content: "answer" } }] },
    { id: "k", choices: [{ index: 0, delta: {}, finish_reason: "stop", stop_sequence: "END" }] },
    "data: [DONE]"
  ),
  "m"
) as any;
const kmsg = kiro?.choices?.[0]?.message ?? {};
check("a reasoning block end drops the earlier attempt's thinking", kmsg.reasoning_content === "thinking", String(kmsg.reasoning_content));
check("the reasoning signature is kept", kmsg.reasoning_signature === "sig-1");
check("redacted reasoning is kept as sent", JSON.stringify(kmsg.reasoning_redacted) === '["opaque"]');
check("the stop sequence is on the choice", kiro?.choices?.[0]?.stop_sequence === "END");
check("a finished stream is not marked cut", !isTruncatedStreamBody(kiro));

const two = parseSSEToOpenAIResponse(
  sse(
    { id: "n", choices: [{ index: 1, delta: { content: "B" } }, { index: 0, delta: { content: "A" } }] },
    { id: "n", choices: [{ index: 0, delta: {}, finish_reason: "stop", stop_details: { type: "x" } }] },
    { id: "n", choices: [{ index: 1, delta: {}, finish_reason: "stop" }] },
    "data: [DONE]"
  ),
  "m"
) as any;
check("n > 1: each choice keeps its own text",
  two?.choices?.[0]?.message?.content === "A" && two?.choices?.[1]?.message?.content === "B");
check("n > 1: stop details stay on their own choice",
  two?.choices?.[0]?.stop_details?.type === "x" && two?.choices?.[1]?.stop_details === undefined);
check("an empty body is no answer", parseSSEToOpenAIResponse("", "m") === null);

// ── Claude parser ───────────────────────────────────────────────────────────────────────
const cutClaude = parseSSEToClaudeResponse(
  sse(
    { type: "message_start", message: { id: "msg_1", role: "assistant", model: "c" } },
    { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
    { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "hi" } },
    { type: "content_block_stop", index: 0 },
    { type: "content_block_start", index: 1, content_block: { type: "tool_use", id: "tu", name: "f", input: {} } },
    { type: "content_block_delta", index: 1, delta: { type: "input_json_delta", partial_json: '{"a":' } }
  ),
  "c"
) as any;
check("a cut Claude stream ends with max_tokens", cutClaude?.stop_reason === "max_tokens");
check("a cut Claude stream withholds its cut tool_use",
  Array.isArray(cutClaude?.content) && !cutClaude.content.some((b: any) => b.type === "tool_use"));
check("a cut Claude stream keeps its text", cutClaude?.content?.[0]?.text === "hi");

// ── Responses parser ────────────────────────────────────────────────────────────────────
const resp = parseSSEToResponsesOutput(
  sse({ type: "response.created", response: { status: "in_progress", output: [] } }),
  "r"
) as any;
check("a Responses body without an id gets a resp_ id", typeof resp?.id === "string" && resp.id.startsWith("resp"), String(resp?.id));

// ── reasoning tags ──────────────────────────────────────────────────────────────────────
const { shouldParseTextualReasoningTags } = await import(
  "../../open-sse/handlers/responseSanitizer/reasoning.ts"
);
check("MiniMax M3 on the direct tier parses textual reasoning", shouldParseTextualReasoningTags("minimax", "MiniMax-M3"));
check("MiniMax M3 on another tier parses textual reasoning", shouldParseTextualReasoningTags("opencode", "minimax-m3"));
check("an older MiniMax model on the direct tier does not", !shouldParseTextualReasoningTags("minimax", "MiniMax-M2"));

// ── textual tool call ───────────────────────────────────────────────────────────────────
const { matchTextualToolCall } = await import("../../open-sse/handlers/sseParser/geminiResponse.ts");
const m = matchTextualToolCall('Let me look.\n[Tool call: read]\nArguments: {"p":"a"}');
check("the textual tool call is found with the text before it",
  m?.name === "read" && m?.rawArgs === '{"p":"a"}' && m?.prefix === "Let me look.\n");
check("a mark without arguments is no tool call", matchTextualToolCall("[Tool call: read] nothing") === null);
const spaces = "[Tool call: x]" + " ".repeat(200_000) + "y";
const t0 = performance.now();
matchTextualToolCall(spaces);
const ms = performance.now() - t0;
check("a long run of spaces is read in one pass", ms < 200, `${ms.toFixed(1)} ms`);

// ── usage ───────────────────────────────────────────────────────────────────────────────
const { applyCacheHitTokensToUsage } = await import(
  "../../open-sse/handlers/responseSanitizer/cacheHitTokens.ts"
);
const u1: Record<string, unknown> = { prompt_tokens: 100, prompt_tokens_details: { cached_tokens: 0 } };
applyCacheHitTokensToUsage({ prompt_cache_hit_tokens: 40 }, u1);
check("a reported cached 0 stays", (u1.prompt_tokens_details as any).cached_tokens === 0);
const u2: Record<string, unknown> = { prompt_tokens: 100 };
applyCacheHitTokensToUsage({ prompt_cache_hit_tokens: 40 }, u2);
check("a flat cache hit becomes the detail figure", (u2.prompt_tokens_details as any)?.cached_tokens === 40);
const u3: Record<string, unknown> = { prompt_tokens: 10 };
applyCacheHitTokensToUsage({ cache_read_input_tokens: 40 }, u3);
check("a cache read larger than the prompt is left out", u3.prompt_tokens_details === undefined);
const u4: Record<string, unknown> = { prompt_tokens: 10 };
applyCacheHitTokensToUsage({ prompt_cache_hit_tokens: "5" }, u4);
check("a cache read that is not a number is left out", u4.prompt_tokens_details === undefined);

const { sanitizeOpenAIResponse } = (await import("../../open-sse/handlers/responseSanitizer.ts")) as any;
if (typeof sanitizeOpenAIResponse === "function") {
  const out = sanitizeOpenAIResponse({
    id: "x",
    object: "chat.completion",
    choices: [{ index: 0, message: { role: "assistant", content: "a" }, finish_reason: "stop" }],
    usage: { prompt_tokens: 100, completion_tokens: 2, total_tokens: 102 },
  });
  check("a plain chat usage passes", out?.usage?.prompt_tokens === 100);
}

const { normalizeResponsesContextUsage } = await import(
  "../../open-sse/utils/normalizeResponsesContextUsage.ts"
);
const ru = {
  input_tokens: 100,
  output_tokens: 5,
  total_tokens: 105,
  input_tokens_details: { cache_creation_tokens: 30, cache_creation_in_prompt: false },
};
const once = normalizeResponsesContextUsage(ru, ru) as any;
const twice = normalizeResponsesContextUsage(once, once) as any;
check("cache writes left out of the prompt are added once", once.input_tokens === 130 && once.total_tokens === 135, JSON.stringify(once));
check("a second pass adds nothing", twice.input_tokens === 130);
check("the internal marker never reaches the client", !("cache_creation_in_prompt" in (once.input_tokens_details ?? {})));

write(failed ? `${failed} failed` : "all passed");
process.exit(failed ? 1 : 0);
