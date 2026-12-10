// Tool results that come without their call id, or without their call:
//   - OpenAI -> Claude (translator alone): an id-less tool message or tool_result block takes
//     the oldest waiting tool_use of the latest assistant turn; with nothing waiting it is
//     skipped;
//   - Responses -> Chat: an id-less `function_call_output` / `custom_tool_call_output` takes the
//     oldest waiting call; an output whose call is in an earlier server-side response (a
//     stateless continuation) stays as labelled user text; an id-less orphan is dropped;
//   - an assistant message with `tool_calls: []` goes to an OpenAI target without the empty key,
//     as a plain assistant turn.
// No network: the translators are called directly.
// Run from the repository root:
//   DATA_DIR=$(mktemp -d) npx tsx --tsconfig tsconfig.json tests/checks/check-claude-translate-unpaired-results.mts
for (const level of ["log", "info", "debug", "warn"] as const) console[level] = () => {};
const { openaiToClaudeRequest } =
  await import("../../open-sse/translator/request/openai-to-claude.ts");
const { openaiResponsesToOpenAIRequest } =
  await import("../../open-sse/translator/request/openai-responses.ts");
const { filterToOpenAIFormat } = await import("../../open-sse/translator/helpers/openaiHelper.ts");

let failed = 0;
const check = (name: string, ok: boolean, detail = "") => {
  if (!ok) failed++;
  process.stdout.write(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}\n`);
};
const call = (id: string, name = "read") => ({
  id,
  type: "function",
  function: { name, arguments: "{}" },
});

// --- OpenAI -> Claude ---------------------------------------------------------------------
{
  const out: any = openaiToClaudeRequest(
    "claude-sonnet-4-5",
    {
      messages: [
        { role: "user", content: "go" },
        { role: "assistant", content: null, tool_calls: [call("a"), call("b")] },
        { role: "tool", tool_call_id: "b", content: "B" },
        { role: "tool", content: "A?" },
      ],
    },
    false
  );
  const results = out.messages
    .flatMap((m: any) => m.content)
    .filter((b: any) => b.type === "tool_result")
    .map((b: any) => `${b.tool_use_id}=${b.content}`);
  check(
    "an id-less tool message takes the call still waiting",
    JSON.stringify(results) === JSON.stringify(["a=A?", "b=B"]),
    JSON.stringify(results)
  );
}
{
  const out: any = openaiToClaudeRequest(
    "claude-sonnet-4-5",
    {
      messages: [
        { role: "user", content: "go" },
        { role: "assistant", content: [{ type: "tool_use", id: "t1", name: "read", input: {} }] },
        { role: "user", content: [{ type: "tool_result", content: "R", is_error: true }] },
      ],
    },
    false
  );
  const r = out.messages.flatMap((m: any) => m.content).find((b: any) => b.type === "tool_result");
  check(
    "an id-less tool_result block takes t1",
    r?.tool_use_id === "t1" && r.is_error === true,
    JSON.stringify(r)
  );
}
{
  const out: any = openaiToClaudeRequest(
    "claude-sonnet-4-5",
    {
      messages: [
        { role: "user", content: "go" },
        { role: "tool", content: "lost" },
      ],
    },
    false
  );
  check(
    "with no call waiting an id-less result is skipped",
    !out.messages.flatMap((m: any) => m.content).some((b: any) => b.type === "tool_result")
  );
}

// --- Responses -> Chat ----------------------------------------------------------------------
const responses = (input: any[]) =>
  openaiResponsesToOpenAIRequest("gpt-x", { model: "gpt-x", input }, false, {}) as any;
{
  const out = responses([
    { type: "message", role: "user", content: [{ type: "input_text", text: "go" }] },
    { type: "function_call", call_id: "c1", name: "read", arguments: "{}" },
    { type: "function_call", call_id: "c2", name: "grep", arguments: "{}" },
    { type: "function_call_output", output: "first" },
    { type: "function_call_output", call_id: "c2", output: "second" },
  ]);
  const tools = out.messages
    .filter((m: any) => m.role === "tool")
    .map((m: any) => `${m.tool_call_id}=${m.content}`);
  check(
    "an id-less output takes the oldest waiting call, a named one its own",
    JSON.stringify(tools) === JSON.stringify(["c1=first", "c2=second"]),
    JSON.stringify(tools)
  );
}
{
  const out = responses([
    { type: "custom_tool_call", call_id: "x1", name: "apply_patch", input: "*** patch" },
    { type: "custom_tool_call_output", output: "done" },
  ]);
  const tool = out.messages.find((m: any) => m.role === "tool");
  check(
    "custom tool output without id takes its call",
    tool?.tool_call_id === "x1",
    JSON.stringify(tool)
  );
}
{
  const out = responses([
    { type: "function_call_output", call_id: "prev_call", output: "from before" },
    { type: "function_call_output", output: "no id at all" },
    { type: "message", role: "user", content: [{ type: "input_text", text: "continue" }] },
  ]);
  const roles = out.messages.map((m: any) => m.role);
  const labelled = out.messages.find(
    (m: any) => m.role === "user" && String(m.content).includes("prev_call")
  );
  check(
    "an output of a call from an earlier response stays as labelled user text",
    !roles.includes("tool") && String(labelled?.content).includes("from before"),
    JSON.stringify(out.messages)
  );
  check(
    "an id-less orphan output is dropped",
    !JSON.stringify(out.messages).includes("no id at all")
  );
}

{
  // An id-less output that comes before the output naming the same call does not take that
  // call (no duplicate result); it takes the call no output names.
  const out = responses([
    { type: "function_call", call_id: "h1", name: "read", arguments: "{}" },
    { type: "function_call", call_id: "h2", name: "read", arguments: "{}" },
    { type: "function_call_output", output: "loose" },
    { type: "function_call_output", call_id: "h1", output: "named" },
  ]);
  const tools = out.messages
    .filter((m: any) => m.role === "tool")
    .map((m: any) => `${m.tool_call_id}=${m.content}`);
  check(
    "an id-less output never doubles a call that a later output names",
    JSON.stringify(tools) === JSON.stringify(["h2=loose", "h1=named"]),
    JSON.stringify(tools)
  );
  const allNamed = responses([
    { type: "function_call", call_id: "k1", name: "read", arguments: "{}" },
    { type: "function_call_output", output: "extra" },
    { type: "function_call_output", call_id: "k1", output: "real" },
  ]);
  const t2 = allNamed.messages
    .filter((m: any) => m.role === "tool")
    .map((m: any) => `${m.tool_call_id}=${m.content}`);
  check(
    "an id-less extra output with every call named is dropped",
    JSON.stringify(t2) === JSON.stringify(["k1=real"]),
    JSON.stringify(t2)
  );
}
{
  // An id-less output after a newer turn does not reach back to an older turn's open call.
  const out = responses([
    { type: "function_call", call_id: "old1", name: "read", arguments: "{}" },
    { type: "message", role: "user", content: [{ type: "input_text", text: "next" }] },
    { type: "function_call", call_id: "new1", name: "read", arguments: "{}" },
    { type: "function_call_output", output: "for new1" },
  ]);
  const tools = out.messages
    .filter((m: any) => m.role === "tool")
    .map((m: any) => `${m.tool_call_id}=${m.content}`);
  check(
    "an id-less output takes a call of its own turn",
    JSON.stringify(tools) === JSON.stringify(["new1=for new1"]),
    JSON.stringify(tools)
  );
  const parallel = responses([
    { type: "function_call", call_id: "p1", name: "read", arguments: "{}" },
    { type: "reasoning", summary: [] },
    { type: "function_call", call_id: "p2", name: "read", arguments: "{}" },
    { type: "function_call_output", output: "one" },
    { type: "function_call_output", output: "two" },
  ]);
  const tp = parallel.messages
    .filter((m: any) => m.role === "tool")
    .map((m: any) => `${m.tool_call_id}=${m.content}`);
  check(
    "parallel calls (a reasoning item between them) are one group, outputs in order",
    JSON.stringify(tp) === JSON.stringify(["p1=one", "p2=two"]),
    JSON.stringify(tp)
  );
}

// --- Empty tool_calls -------------------------------------------------------------------------
{
  const out: any = filterToOpenAIFormat({
    model: "gpt-x",
    messages: [
      { role: "user", content: "hi" },
      { role: "assistant", content: "Hello", tool_calls: [], reasoning_content: "x" },
      { role: "user", content: "again" },
    ],
  });
  const a = out.messages.find((m: any) => m.role === "assistant");
  check(
    "tool_calls: [] is removed and the text kept",
    a && !("tool_calls" in a) && a.content === "Hello",
    JSON.stringify(a)
  );
  const real: any = filterToOpenAIFormat({
    model: "gpt-x",
    messages: [
      { role: "user", content: "hi" },
      { role: "assistant", content: null, tool_calls: [call("z")] },
      { role: "tool", tool_call_id: "z", content: "ok" },
    ],
  });
  check("real tool calls are kept", real.messages[1].tool_calls?.length === 1);
}

process.stdout.write(failed ? `\n${failed} FAILED\n` : "\nall passed\n");
process.exit(failed ? 1 : 0);
