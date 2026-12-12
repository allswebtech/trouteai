// A tool name that is not text (a number, an object, or no name where one is read) made the
// request translators throw a TypeError ("part.name.trim is not a function"), which the client
// read as such. The request stays refused with a 400, now as a typed error in plain words.
// Requests that were translated before still are, and a tool or tool call with an empty name is
// still left out where it was. Fake data only; no network. Run from the repository root:
//   sh tests/checks/run.sh check-w2-tool-name.mts
for (const level of ["log", "info", "debug", "warn"] as const) console[level] = () => {};
const { translateRequest, initTranslators } = await import("../../open-sse/translator/index.ts");
const { FORMATS } = await import("../../open-sse/translator/formats.ts");
await initTranslators();

let failed = 0;
const check = (name: string, ok: boolean, detail = "") => {
  if (!ok) failed++;
  process.stdout.write(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}\n`);
};
type Json = Record<string, any>;

function attempt(from: string, to: string, provider: string, body: Json) {
  try {
    const payload = translateRequest(from, to, "claude-sonnet-5", structuredClone(body), true, null, provider, null) as Json;
    return { ok: true, payload } as { ok: boolean; payload?: Json; error?: any };
  } catch (error) {
    return { ok: false, error } as { ok: boolean; payload?: Json; error?: any };
  }
}
const describe = (r: { ok: boolean; error?: any }) =>
  r.ok ? "translated" : `${r.error?.statusCode ?? "untyped"} ${r.error?.message}`;
function refused(name: string, from: string, to: string, provider: string, body: Json, words: string) {
  const r = attempt(from, to, provider, body);
  check(
    name,
    !r.ok &&
      r.error?.statusCode === 400 &&
      r.error?.errorType === "invalid_request_error" &&
      String(r.error?.message).startsWith("Invalid request: ") &&
      String(r.error?.message).includes(words) &&
      !/is not a function|Cannot read/.test(String(r.error?.message)),
    describe(r)
  );
}
function translated(name: string, from: string, to: string, provider: string, body: Json) {
  const r = attempt(from, to, provider, body);
  check(name, r.ok, describe(r));
  return r.payload ?? {};
}

const { OPENAI, CLAUDE, GEMINI } = FORMATS;
const user = (content: unknown) => ({ role: "user", content });
const toolUse = (name: unknown) => ({ type: "tool_use", id: "toolu_1", ...(name === undefined ? {} : { name }), input: {} });
const afterToolUse = (name: unknown) => ({
  messages: [
    user("hi"),
    { role: "assistant", content: [toolUse(name)] },
    user([{ type: "tool_result", tool_use_id: "toolu_1", content: "x" }]),
  ],
});
const afterToolCall = (name: unknown) => ({
  messages: [
    user("hi"),
    { role: "assistant", content: null, tool_calls: [{ id: "c1", type: "function", function: { name, arguments: "{}" } }] },
    { role: "tool", tool_call_id: "c1", content: "x" },
  ],
});
const USE_WORDS = "the name of a tool_use block is not text";
const CALL_WORDS = "the name of a tool call is not text";
const TOOL_WORDS = "the name of a tool is not text";

// ---- OpenAI -> Claude ----------------------------------------------------------------------------
refused("OpenAI to Claude: a tool_use name that is a number is a typed 400", OPENAI, CLAUDE, "claude", afterToolUse(5), USE_WORDS);
refused("OpenAI to Claude: a tool_use name that is an object is a typed 400", OPENAI, CLAUDE, "claude", afterToolUse({ a: 1 }), USE_WORDS);
refused("OpenAI to Claude: a tool call name that is a number is a typed 400", OPENAI, CLAUDE, "anthropic", afterToolCall(5), CALL_WORDS);
const okCall = translated("OpenAI to Claude: a tool call with a name is still translated", OPENAI, CLAUDE, "claude", afterToolCall("f"));
check("OpenAI to Claude: the tool call is a tool_use block", JSON.stringify(okCall.messages ?? []).includes('"type":"tool_use"'));
const emptyCall = translated("OpenAI to Claude: a tool call with an empty name is still translated", OPENAI, CLAUDE, "claude", afterToolCall(""));
check("OpenAI to Claude: the empty-named tool call is still left out", !JSON.stringify(emptyCall.messages ?? []).includes('"type":"tool_use"'));
const emptyUse = translated("OpenAI to Claude: a tool_use with an empty name is still translated", OPENAI, CLAUDE, "claude", afterToolUse(""));
check("OpenAI to Claude: the empty-named tool_use is still left out", !JSON.stringify(emptyUse.messages ?? []).includes('"type":"tool_use"'));

// ---- Claude -> a Claude provider (prepareClaudeRequest) ------------------------------------------
refused("Claude passthrough: a tool_use name that is a number is a typed 400", CLAUDE, CLAUDE, "claude", afterToolUse(5), USE_WORDS);
refused("Claude to MiniMax: a tool_use name that is an object is a typed 400", CLAUDE, CLAUDE, "minimax", afterToolUse({ a: 1 }), USE_WORDS);
refused("Claude passthrough: a tool name that is a number is a typed 400", CLAUDE, CLAUDE, "claude",
  { messages: [user("hi")], tools: [{ name: 5, input_schema: { type: "object" } }] }, TOOL_WORDS);
refused("Claude to MiniMax: an OpenAI-shaped tool name that is a number is a typed 400", CLAUDE, CLAUDE, "minimax",
  { messages: [user("hi")], tools: [{ type: "function", function: { name: 5, parameters: { type: "object" } } }] }, TOOL_WORDS);
const okTools = translated("Claude passthrough: named tools are still passed on", CLAUDE, CLAUDE, "claude",
  { messages: [user("hi")], tools: [{ name: "f", input_schema: { type: "object" } }, { name: "", input_schema: { type: "object" } }] });
check("Claude passthrough: the empty-named tool is still left out", okTools.tools?.length === 1 && okTools.tools[0].name === "f",
  JSON.stringify(okTools.tools?.map((t: Json) => t.name)));
const okUse = translated("Claude passthrough: a named tool_use is still passed on", CLAUDE, CLAUDE, "claude", afterToolUse("f"));
check("Claude passthrough: the tool_use keeps its name", JSON.stringify(okUse.messages ?? []).includes('"name":"f"'));

// ---- Claude -> Gemini ------------------------------------------------------------------------------
refused("Claude to Gemini: a tool_use name that is a number is a typed 400", CLAUDE, GEMINI, "gemini", afterToolUse(5), USE_WORDS);
refused("Claude to Gemini: a tool_use without a name is a typed 400", CLAUDE, GEMINI, "gemini", afterToolUse(undefined), USE_WORDS);
const okGemini = translated("Claude to Gemini: a named tool_use is still translated", CLAUDE, GEMINI, "gemini", afterToolUse("f"));
// A tool_use with no thought signature is replayed as context text (Gemini 3 refuses an
// unsigned functionCall with a 400): the result keeps the call's name as its source.
check("Claude to Gemini: an unsigned call's result keeps the name",
  JSON.stringify(okGemini.contents ?? []).includes('<previous_tool_result_context source=\\"f\\">') &&
    !JSON.stringify(okGemini.contents ?? []).includes('"functionCall"'),
  JSON.stringify(okGemini.contents ?? []).slice(0, 200));

process.stdout.write(failed ? `${failed} failed\n` : "all passed\n");
process.exit(failed ? 1 : 0);
