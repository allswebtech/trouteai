// Buffered upstream streams for non-streaming clients: a stream that ends after some output but
// before its format's terminal signal is reported as cut (`length`, Claude `max_tokens`,
// Responses `incomplete`), never as a clean stop. Finished streams keep their own finish. No
// network.
//   DATA_DIR=$(mktemp -d) npx tsx --tsconfig tsconfig.json tests/checks/check-claude-translate-b-cut-streams.mts
import {
  parseSSEToClaudeResponse,
  parseSSEToOpenAIResponse,
  parseSSEToResponsesOutput,
} from "../../open-sse/handlers/sseParser.ts";
import { parseSSEToGeminiResponse } from "../../open-sse/handlers/sseParser/geminiResponse.ts";
import { hasSseDoneMarker } from "../../open-sse/handlers/sseParser/truncation.ts";
import { translateNonStreamingResponse } from "../../open-sse/handlers/responseTranslator.ts";
import { FORMATS } from "../../open-sse/translator/formats.ts";

const write = (line: string) => process.stdout.write(line + "\n");
for (const k of ["log", "info", "warn", "debug"] as const) console[k] = () => {};

let failed = 0;
const check = (name: string, ok: boolean, detail = "") => {
  if (!ok) failed++;
  write(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`);
};
type Rec = Record<string, any>;
const sse = (frames: Rec[], done = false) =>
  frames.map((f) => `data: ${JSON.stringify(f)}\n\n`).join("") + (done ? "data: [DONE]\n\n" : "");
const eventSse = (frames: Rec[], done = false) =>
  frames.map((f) => `event: ${f.type}\ndata: ${JSON.stringify(f)}\n\n`).join("") +
  (done ? "data: [DONE]\n\n" : "");

// --- OpenAI chat chunks ------------------------------------------------------------------------
{
  const chunk = (delta: Rec, finish: string | null = null) => ({
    id: "c",
    model: "m",
    choices: [{ index: 0, delta, finish_reason: finish }],
  });
  const finish = (raw: string) =>
    (parseSSEToOpenAIResponse(raw, "m") as Rec | null)?.choices?.[0]?.finish_reason;
  check(
    "chat: cut after text -> length",
    finish(sse([chunk({ content: "half an an" })])) === "length"
  );
  check(
    "chat: cut after reasoning only -> length",
    finish(sse([chunk({ reasoning_content: "thinking" })])) === "length"
  );
  check(
    "chat: finish_reason stop kept",
    finish(sse([chunk({ content: "done" }), chunk({}, "stop")])) === "stop"
  );
  check(
    "chat: [DONE] without a finish_reason stays stop",
    finish(sse([chunk({ content: "done" })], true)) === "stop"
  );
  check(
    "chat: finish_reason length from the upstream kept",
    finish(sse([chunk({ content: "x" }), chunk({}, "length")])) === "length"
  );
  check(
    "chat: a cut stream with a tool call still ends tool_calls",
    finish(
      sse([
        chunk({
          tool_calls: [{ index: 0, id: "t1", function: { name: "f", arguments: "{}" } }],
        }),
      ])
    ) === "tool_calls"
  );
  check(
    "chat: no output and no finish keeps stop (nothing was cut)",
    finish(sse([chunk({ role: "assistant" })])) === "stop"
  );
  check(
    "chat: the text [DONE] inside an answer is not the end marker",
    finish(sse([chunk({ content: "the word [DONE] in text" })])) === "length"
  );
}

// --- Claude message events -----------------------------------------------------------------------
{
  const start = {
    type: "message_start",
    message: { id: "msg_1", model: "claude", role: "assistant" },
  };
  const blockStart = {
    type: "content_block_start",
    index: 0,
    content_block: { type: "text", text: "" },
  };
  const delta = {
    type: "content_block_delta",
    index: 0,
    delta: { type: "text_delta", text: "part" },
  };
  const stopBlock = { type: "content_block_stop", index: 0 };
  const msgDelta = {
    type: "message_delta",
    delta: { stop_reason: "end_turn" },
    usage: { output_tokens: 3 },
  };
  const stop = { type: "message_stop" };
  const reason = (raw: string) =>
    (parseSSEToClaudeResponse(raw, "claude") as Rec | null)?.stop_reason;
  check(
    "claude: cut after text -> max_tokens",
    reason(eventSse([start, blockStart, delta])) === "max_tokens"
  );
  check(
    "claude: message_delta stop_reason kept",
    reason(eventSse([start, blockStart, delta, stopBlock, msgDelta])) === "end_turn"
  );
  check(
    "claude: message_stop alone is terminal",
    reason(eventSse([start, blockStart, delta, stopBlock, stop])) === "end_turn"
  );
  check(
    "claude: a relay's [DONE] is terminal",
    reason(eventSse([start, blockStart, delta], true)) === "end_turn"
  );
  check("claude: no content keeps end_turn", reason(eventSse([start])) === "end_turn");
  const cut = parseSSEToClaudeResponse(eventSse([start, blockStart, delta]), "claude");
  const chat = translateNonStreamingResponse(cut, FORMATS.CLAUDE, FORMATS.OPENAI) as Rec;
  check(
    "claude cut answer reaches a Chat client as length",
    chat?.choices?.[0]?.finish_reason === "length",
    JSON.stringify(chat?.choices?.[0])
  );
}

// --- Responses events ------------------------------------------------------------------------
{
  const created = {
    type: "response.created",
    response: { id: "r1", status: "in_progress", output: [] },
  };
  const added = {
    type: "response.output_item.added",
    output_index: 0,
    item: { type: "message", id: "m1", role: "assistant", content: [] },
  };
  const text = { type: "response.output_text.delta", output_index: 0, delta: "partial" };
  const completed = {
    type: "response.completed",
    response: { id: "r1", status: "completed", output: [] },
  };
  const cut = parseSSEToResponsesOutput(sse([created, added, text]), "m") as Rec;
  check(
    "responses: cut after text -> incomplete, max_output_tokens",
    cut.status === "incomplete" && cut.incomplete_details?.reason === "max_output_tokens",
    JSON.stringify({ status: cut.status, d: cut.incomplete_details })
  );
  const cutDone = parseSSEToResponsesOutput(sse([created, added, text], true), "m") as Rec;
  check("responses: [DONE] alone is not terminal", cutDone.status === "incomplete");
  const ok = parseSSEToResponsesOutput(sse([created, added, text, completed]), "m") as Rec;
  check("responses: response.completed kept", ok.status === "completed" && !ok.incomplete_details);
  const noOutput = parseSSEToResponsesOutput(sse([created]), "m") as Rec;
  check("responses: no output keeps in_progress", noOutput.status === "in_progress");
  const filtered = parseSSEToResponsesOutput(
    sse([
      created,
      added,
      text,
      {
        type: "response.incomplete",
        response: {
          id: "r1",
          status: "incomplete",
          incomplete_details: { reason: "content_filter" },
          output: [],
        },
      },
    ]),
    "m"
  ) as Rec;
  check(
    "responses: the upstream's own incomplete_details is kept",
    filtered.status === "incomplete" && filtered.incomplete_details?.reason === "content_filter"
  );
  const chatCut = translateNonStreamingResponse(
    cut,
    FORMATS.OPENAI_RESPONSES,
    FORMATS.OPENAI
  ) as Rec;
  const chatFiltered = translateNonStreamingResponse(
    filtered,
    FORMATS.OPENAI_RESPONSES,
    FORMATS.OPENAI
  ) as Rec;
  check(
    "responses cut answer reaches a Chat client as length, filtered as content_filter",
    chatCut?.choices?.[0]?.finish_reason === "length" &&
      chatFiltered?.choices?.[0]?.finish_reason === "content_filter"
  );
}

// --- Gemini -----------------------------------------------------------------------------------
{
  const textFrame = { response: { candidates: [{ content: { parts: [{ text: "partial" }] } }] } };
  const stopFrame = { response: { candidates: [{ finishReason: "STOP" }] } };
  const finish = (raw: string) =>
    (parseSSEToGeminiResponse(raw, "m") as Rec | null)?.choices?.[0]?.finish_reason;
  check("gemini: cut after text -> length", finish(sse([textFrame])) === "length");
  check("gemini: finishReason STOP kept", finish(sse([textFrame, stopFrame])) === "stop");
  check("gemini: [DONE] is terminal", finish(sse([textFrame], true)) === "stop");
  check(
    "gemini: MAX_TOKENS from the upstream kept",
    finish(sse([textFrame, { response: { candidates: [{ finishReason: "MAX_TOKENS" }] } }])) ===
      "length"
  );
}

// --- non-streamed Claude answers with no content blocks ----------------------------------------
{
  const body = (stop: string | null) => ({
    id: "msg_1",
    type: "message",
    role: "assistant",
    model: "claude",
    content: [],
    stop_reason: stop,
    usage: { input_tokens: 10, output_tokens: 0 },
  });
  const out = (stop: string | null) =>
    translateNonStreamingResponse(body(stop), FORMATS.CLAUDE, FORMATS.OPENAI) as Rec;
  const cut = out("max_tokens");
  check(
    "content [] + max_tokens is translated and ends length",
    cut?.object === "chat.completion" &&
      cut.choices?.[0]?.finish_reason === "length" &&
      cut.choices?.[0]?.message?.content === "",
    JSON.stringify(cut)
  );
  check(
    "content [] + model_context_window_exceeded ends length",
    out("model_context_window_exceeded")?.choices?.[0]?.finish_reason === "length"
  );
  check(
    "content [] + end_turn is translated (empty answer, stop)",
    out("end_turn")?.choices?.[0]?.finish_reason === "stop"
  );
  check(
    "content [] + refusal still ends content_filter",
    out("refusal")?.choices?.[0]?.finish_reason === "content_filter"
  );
  const raw = { type: "error", error: { type: "overloaded_error", message: "busy" } };
  check(
    "a Claude error body (no stop_reason) is left as it is",
    translateNonStreamingResponse(raw, FORMATS.CLAUDE, FORMATS.OPENAI) === raw
  );
}

// --- the [DONE] reader ------------------------------------------------------------------------
{
  check("[DONE] line found", hasSseDoneMarker("data: x\n\ndata: [DONE]\n\n"));
  check("[DONE] with CRLF and spaces found", hasSseDoneMarker("data:  [DONE] \r\n"));
  check(
    "[DONE] at the very end without a newline found",
    hasSseDoneMarker("data: x\n\ndata: [DONE]")
  );
  check("[DONE] inside a JSON line not taken", !hasSseDoneMarker('data: {"t":"[DONE]"}\n'));
  check("non-string input handled", !hasSseDoneMarker(null) && !hasSseDoneMarker(undefined));
  // One long line that repeats the marker text is looked at once, not once per mention.
  const long = 'data: {"t":"' + "[DONE]".repeat(200_000) + '"}\n';
  const t0 = performance.now();
  const found = hasSseDoneMarker(long);
  const ms = performance.now() - t0;
  write(`INFO  1.2 MB line with 200,000 marker mentions: ${ms.toFixed(1)} ms`);
  check("many mentions on one line stay linear", !found && ms < 200, `${ms.toFixed(1)} ms`);
}

write(failed === 0 ? "PASS  all cut stream checks" : `FAIL  ${failed} cut stream checks`);
process.exit(failed === 0 ? 0 : 1);
