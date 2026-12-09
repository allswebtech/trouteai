// Streamed tool-call arguments and cache-write usage across formats: each emitted argument delta
// no longer keeps a copy of all earlier argument text alive (memory per live stream), and a
// Claude answer's cache write, which its OpenAI-shaped usage leaves out of prompt_tokens, is
// not taken off again on the way back to a Claude client. No network.
//   DATA_DIR=$(mktemp -d) npx tsx --tsconfig tsconfig.json tests/checks/check-claude-translate-b-answer-usage.mts
import v8 from "node:v8";
import vm from "node:vm";
import { appendedArgumentText } from "../../open-sse/translator/helpers/toolArgumentTail.ts";
import { appendToolCallArgumentDelta } from "../../open-sse/utils/toolCallArguments.ts";
import {
  claudeUsageFromOpenAI,
  openaiToClaudeResponse,
} from "../../open-sse/translator/response/openai-to-claude.ts";
import { claudeToOpenAIResponse } from "../../open-sse/translator/response/claude-to-openai.ts";
import { openaiToOpenAIResponsesResponse } from "../../open-sse/translator/response/openai-responses.ts";
import { translateNonStreamingResponse } from "../../open-sse/handlers/responseTranslator.ts";
import { initState } from "../../open-sse/translator/index.ts";
import { FORMATS } from "../../open-sse/translator/formats.ts";

const write = (line: string) => process.stdout.write(line + "\n");
for (const k of ["log", "info", "warn", "debug"] as const) console[k] = () => {};

let failed = 0;
const check = (name: string, ok: boolean, detail = "") => {
  if (!ok) failed++;
  write(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`);
};
type Rec = Record<string, any>;
const flat = (out: unknown): Rec[] => (Array.isArray(out) ? out : out ? [out] : []) as Rec[];

// --- the appended text equals the old slice ----------------------------------------------------
{
  const cases: Array<[string, unknown]> = [
    ["", '{"a":'],
    ['{"a":', '"x"}'],
    ['{"a":', '{"a":"xy"}'], // growing snapshot
    ['{"a":"xy"}', '{"a":"xy"}'], // repeat
    ['{"a":"l', "l"], // repeated character delta
    ["{", { a: 1 }], // object fragment
    ['{"a":1}', null],
    ["", ""],
  ];
  let ok = true;
  const bad: string[] = [];
  for (const [existing, incoming] of cases) {
    const next = appendToolCallArgumentDelta(existing, incoming);
    const got = appendedArgumentText(incoming, existing.length, next);
    const want = next.slice(existing.length);
    if (got !== want) {
      ok = false;
      bad.push(JSON.stringify({ existing, incoming, got, want }));
    }
  }
  check("appended text is the same as slicing the grown buffer, every shape", ok, bad.join(" "));
}

// --- memory of a long streamed tool call (Claude client) ----------------------------------------
v8.setFlagsFromString("--expose-gc");
const gc = vm.runInNewContext("gc") as () => void;
const heap = () => {
  gc();
  gc();
  return process.memoryUsage().heapUsed;
};
{
  const state: Rec = initState(FORMATS.CLAUDE);
  const kept: Rec[] = [];
  const chunk = (delta: Rec, finish: string | null = null) => ({
    id: "c1",
    model: "m",
    choices: [{ index: 0, delta, finish_reason: finish }],
  });
  kept.push(
    ...flat(
      openaiToClaudeResponse(
        chunk({
          role: "assistant",
          tool_calls: [
            {
              index: 0,
              id: "call_1",
              type: "function",
              function: { name: "Write", arguments: "" },
            },
          ],
        }),
        state
      )
    )
  );
  const before = heap();
  const N = 1500;
  const piece = "x".repeat(60);
  kept.push(
    ...flat(
      openaiToClaudeResponse(
        chunk({ tool_calls: [{ index: 0, function: { arguments: '{"content":"' } }] }),
        state
      )
    )
  );
  for (let i = 0; i < N; i++) {
    // Each fragment is a fresh string, as JSON.parse makes it for every SSE chunk.
    const fragment = JSON.parse(JSON.stringify(piece + String(i % 10)));
    kept.push(
      ...flat(
        openaiToClaudeResponse(
          chunk({ tool_calls: [{ index: 0, function: { arguments: fragment } }] }),
          state
        )
      )
    );
  }
  const grew = heap() - before;
  const deltas = kept.filter((e) => e.delta?.type === "input_json_delta");
  const joined = deltas.map((e) => e.delta.partial_json).join("");
  check(
    "the streamed deltas still add up to the whole argument text",
    deltas.length === N + 1 && joined.startsWith('{"content":"') && joined.length === 12 + N * 61,
    `${deltas.length} deltas, ${joined.length} chars`
  );
  // Before: every delta held a flat copy of the buffer at its time, about N^2 * 61 / 2 bytes
  // (68 MB here). Now the deltas hold their own 61 characters.
  write(`INFO  heap kept by ${N} live deltas: ${(grew / 1024 / 1024).toFixed(1)} MB`);
  check(
    "live deltas keep little memory",
    grew < 16 * 1024 * 1024,
    `${(grew / 1024 / 1024).toFixed(1)} MB`
  );
}
{
  // Chat -> Responses: same argument text, delta by delta.
  const state: Rec = initState(FORMATS.OPENAI_RESPONSES);
  const events: Rec[] = [];
  const push = (delta: Rec, finish: string | null = null) =>
    events.push(
      ...flat(
        openaiToOpenAIResponsesResponse(
          { id: "c", model: "m", choices: [{ index: 0, delta, finish_reason: finish }] },
          state
        )
      )
    );
  push({
    tool_calls: [
      { index: 0, id: "call_1", type: "function", function: { name: "f", arguments: "" } },
    ],
  });
  push({ tool_calls: [{ index: 0, function: { arguments: '{"a":' } }] });
  push({ tool_calls: [{ index: 0, function: { arguments: '{"a":"bc"}' } }] }); // a snapshot
  push({}, "tool_calls");
  const deltas = events
    .filter(
      (e) =>
        e.event === "response.function_call_arguments.delta" ||
        e.type === "response.function_call_arguments.delta"
    )
    .map((e) => (e.data ?? e).delta);
  check(
    "Responses deltas of a snapshot stream are the new text only",
    deltas.join("") === '{"a":"bc"}',
    JSON.stringify(deltas)
  );
}

// --- cache writes across a Claude -> OpenAI -> Claude round trip ---------------------------------
{
  const claudeBody = {
    id: "msg_1",
    type: "message",
    role: "assistant",
    model: "claude",
    content: [{ type: "text", text: "hi" }],
    stop_reason: "end_turn",
    usage: {
      input_tokens: 100,
      output_tokens: 5,
      cache_read_input_tokens: 1000,
      cache_creation_input_tokens: 500,
    },
  };
  const chat = translateNonStreamingResponse(claudeBody, FORMATS.CLAUDE, FORMATS.OPENAI) as Rec;
  check(
    "Claude -> OpenAI: prompt_tokens leaves the write out and says so",
    chat.usage.prompt_tokens === 1100 &&
      chat.usage.prompt_tokens_details.cache_creation_tokens === 500 &&
      chat.usage.prompt_tokens_details.cache_creation_in_prompt === false,
    JSON.stringify(chat.usage)
  );
  const back = translateNonStreamingResponse(chat, FORMATS.OPENAI, FORMATS.CLAUDE) as Rec;
  check(
    "OpenAI -> Claude: input_tokens back to 100, not 0",
    back.usage.input_tokens === 100 &&
      back.usage.cache_read_input_tokens === 1000 &&
      back.usage.cache_creation_input_tokens === 500,
    JSON.stringify(back.usage)
  );
  const streamed = claudeUsageFromOpenAI(chat.usage);
  check("stream path (claudeUsageFromOpenAI): input_tokens 100", streamed.input_tokens === 100);
  const openaiShaped = {
    prompt_tokens: 1600,
    completion_tokens: 5,
    prompt_tokens_details: { cached_tokens: 1000, cache_creation_tokens: 500 },
  };
  check(
    "a plain OpenAI usage (write inside prompt_tokens) still takes it off",
    claudeUsageFromOpenAI(openaiShaped).input_tokens === 100
  );
  check(
    "an explicit cache_creation_in_prompt true takes it off",
    claudeUsageFromOpenAI({
      ...openaiShaped,
      prompt_tokens_details: {
        ...openaiShaped.prompt_tokens_details,
        cache_creation_in_prompt: true,
      },
    }).input_tokens === 100
  );
  check(
    "the flag read from input_tokens_details too",
    claudeUsageFromOpenAI({
      prompt_tokens: 1100,
      input_tokens_details: {
        cached_tokens: 1000,
        cache_creation_tokens: 500,
        cache_creation_in_prompt: false,
      },
    }).input_tokens === 100
  );
  check(
    "a non-boolean flag is ignored",
    claudeUsageFromOpenAI({
      ...openaiShaped,
      prompt_tokens_details: {
        ...openaiShaped.prompt_tokens_details,
        cache_creation_in_prompt: "false",
      },
    }).input_tokens === 100
  );
  const noWrite = translateNonStreamingResponse(
    { ...claudeBody, usage: { input_tokens: 10, output_tokens: 1, cache_read_input_tokens: 5 } },
    FORMATS.CLAUDE,
    FORMATS.OPENAI
  ) as Rec;
  check(
    "no cache write: no flag added",
    !("cache_creation_in_prompt" in (noWrite.usage.prompt_tokens_details ?? {}))
  );
}
{
  // Streamed Claude answer -> OpenAI chunks -> Claude events.
  const state: Rec = initState(FORMATS.OPENAI);
  const chunks: Rec[] = [];
  const feed = (event: Rec) => chunks.push(...flat(claudeToOpenAIResponse(event, state)));
  feed({
    type: "message_start",
    message: {
      id: "msg_1",
      model: "claude",
      usage: {
        input_tokens: 100,
        cache_read_input_tokens: 1000,
        cache_creation_input_tokens: 500,
        output_tokens: 1,
      },
    },
  });
  feed({ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } });
  feed({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "hi" } });
  feed({ type: "content_block_stop", index: 0 });
  feed({ type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 5 } });
  feed({ type: "message_stop" });
  const usage = chunks
    .map((c) => c.usage)
    .filter(Boolean)
    .pop();
  check(
    "streamed Claude -> OpenAI usage marks the write as outside prompt_tokens",
    usage?.prompt_tokens_details?.cache_creation_in_prompt === false &&
      usage?.prompt_tokens_details?.cache_creation_tokens === 500,
    JSON.stringify(usage)
  );
  const back = claudeUsageFromOpenAI(usage);
  check("and back to Claude: input_tokens 100", back.input_tokens === 100, JSON.stringify(back));
}

write(failed === 0 ? "PASS  all answer usage checks" : `FAIL  ${failed} answer usage checks`);
process.exit(failed === 0 ? 0 : 1);
