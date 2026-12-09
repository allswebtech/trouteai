// Streaming a Claude tool call that takes no parameters: the OpenAI-shaped stream must finish
// the call's arguments as "{}", matching the non-streamed response, so clients that parse the
// accumulated arguments get valid JSON instead of an empty string.
// No network: the stream translator is called directly with made-up Claude events.
// Run from the repository root:
//   DATA_DIR=$(mktemp -d) npx tsx --tsconfig tsconfig.json tests/checks/check-claude-translate-empty-tool-args.mts
import { claudeToOpenAIResponse } from "../../open-sse/translator/response/claude-to-openai.ts";

const write = (line: string) => process.stdout.write(line + "\n");
for (const k of ["log", "info", "warn", "debug"] as const) console[k] = () => {};

let failed = 0;
const check = (name: string, ok: boolean, detail = "") => {
  if (!ok) failed++;
  write(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`);
};

type Chunk = { choices: { delta: any }[] };
const deltas = (out: Chunk[] | null) => (out ?? []).map((c) => c.choices[0].delta);
const argPieces = (out: Chunk[] | null) =>
  deltas(out)
    .filter((d) => d?.tool_calls)
    .map((d) => d.tool_calls[0]?.function?.arguments);

// A tool call that streams no input_json_delta at all (a no-parameter tool).
{
  const state: any = { toolCalls: new Map() };
  claudeToOpenAIResponse({ type: "message_start", message: { id: "msg_1", model: "claude-x" } }, state);
  claudeToOpenAIResponse(
    { type: "content_block_start", index: 0, content_block: { type: "tool_use", id: "toolu_1", name: "get_time" } },
    state
  );
  const stopOut = claudeToOpenAIResponse({ type: "content_block_stop", index: 0 }, state) as Chunk[];
  check(
    "no-arg tool: stop emits an arguments delta of \"{}\"",
    argPieces(stopOut).includes("{}"),
    JSON.stringify(argPieces(stopOut))
  );
  check(
    "no-arg tool: the accumulated arguments are \"{}\" not \"\"",
    state.toolCalls.get(0)?.function.arguments === "{}",
    state.toolCalls.get(0)?.function.arguments
  );
}

// A tool call that streamed real arguments must NOT get a spurious "{}" appended on stop.
{
  const state: any = { toolCalls: new Map() };
  claudeToOpenAIResponse({ type: "message_start", message: { id: "msg_2", model: "claude-x" } }, state);
  claudeToOpenAIResponse(
    { type: "content_block_start", index: 0, content_block: { type: "tool_use", id: "toolu_2", name: "set_x" } },
    state
  );
  claudeToOpenAIResponse(
    { type: "content_block_delta", index: 0, delta: { type: "input_json_delta", partial_json: '{"a":1}' } },
    state
  );
  const stopOut = claudeToOpenAIResponse({ type: "content_block_stop", index: 0 }, state) as Chunk[];
  check(
    "tool with args: stop emits no extra arguments delta",
    argPieces(stopOut).length === 0,
    JSON.stringify(argPieces(stopOut))
  );
  check(
    "tool with args: the accumulated arguments stay the streamed value",
    state.toolCalls.get(0)?.function.arguments === '{"a":1}',
    state.toolCalls.get(0)?.function.arguments
  );
}

// A plain text block's stop must not emit any tool_calls delta.
{
  const state: any = { toolCalls: new Map() };
  claudeToOpenAIResponse({ type: "message_start", message: { id: "msg_3", model: "claude-x" } }, state);
  claudeToOpenAIResponse({ type: "content_block_start", index: 0, content_block: { type: "text" } }, state);
  claudeToOpenAIResponse(
    { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "hi" } },
    state
  );
  const stopOut = claudeToOpenAIResponse({ type: "content_block_stop", index: 0 }, state) as Chunk[];
  check("text block: stop emits no tool_calls delta", argPieces(stopOut).length === 0, JSON.stringify(deltas(stopOut)));
}

write(failed ? `\n${failed} FAILED` : "\nall passed");
process.exit(failed ? 1 : 0);
