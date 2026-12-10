// Bedrock Converse: turns alternate user / assistant (a tool result and the user's next text
// share one user turn), tool ids match Bedrock's id pattern while every call keeps its own
// result (an id that normalizes onto another valid id gets a distinct one), Claude-style
// tool_use / tool_result blocks map the same way, and pairs without an id are left out.
// Offline. Run from the repository root:
//   DATA_DIR=$(mktemp -d) npx tsx --tsconfig tsconfig.json tests/checks/check-handoff-executors-services-bedrock.mts
const write = (line: string) => process.stdout.write(`${line}\n`);
for (const level of ["log", "info", "debug", "warn"] as const) console[level] = () => {};

const { openAIToBedrockConverse } = await import("../../open-sse/executors/bedrock.ts");

let failed = 0;
const check = (name: string, ok: boolean, detail = "") => {
  if (!ok) failed++;
  write(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`);
};

type Json = Record<string, any>;
const MODEL = "anthropic.claude-sonnet-4-6";
const convert = (messages: unknown[], extra: Json = {}) =>
  (openAIToBedrockConverse(MODEL, { messages, ...extra }) as Json).messages as Json[];
const alternates = (messages: Json[]) =>
  messages.every((m, i) => i === 0 || m.role !== messages[i - 1].role);
const ID = /^[a-zA-Z0-9_-]+$/;
const toolUseIdsOf = (messages: Json[]) =>
  messages.flatMap((m) =>
    m.content.filter((b: Json) => b.toolUse).map((b: Json) => b.toolUse.toolUseId)
  );
const resultIds = (messages: Json[]) =>
  messages.flatMap((m) =>
    m.content.filter((b: Json) => b.toolResult).map((b: Json) => b.toolResult.toolUseId)
  );
const call = (id: string, name = "lookup") => ({
  id,
  type: "function",
  function: { name, arguments: '{"q":"x"}' },
});

// ---- alternation ----------------------------------------------------------------------------
{
  const out = convert([
    { role: "user", content: "find x" },
    { role: "assistant", content: null, tool_calls: [call("call_1")] },
    { role: "tool", tool_call_id: "call_1", content: "found" },
    { role: "user", content: "now summarise" },
  ]);
  check(
    "alternation: tool result then user text is one user turn",
    out.length === 3 && alternates(out),
    JSON.stringify(out.map((m) => m.role))
  );
  const last = out[2]?.content ?? [];
  check(
    "alternation: the result comes first, the text after it, no filler",
    last[0]?.toolResult?.toolUseId === "call_1" &&
      last[1]?.text === "now summarise" &&
      last.length === 2,
    JSON.stringify(last)
  );
  const twoUsers = convert([
    { role: "user", content: "a" },
    { role: "user", content: "b" },
    { role: "assistant", content: "c" },
    { role: "assistant", content: "d" },
  ]);
  check(
    "alternation: consecutive user and assistant texts merge",
    twoUsers.length === 2 && twoUsers[0].content.length === 2 && twoUsers[1].content.length === 2
  );
  const parallel = convert([
    { role: "user", content: "two" },
    { role: "assistant", content: "", tool_calls: [call("call_a"), call("call_b")] },
    { role: "tool", tool_call_id: "call_a", content: "A" },
    { role: "tool", tool_call_id: "call_b", content: "B" },
    { role: "user", content: "thanks" },
  ]);
  check(
    "alternation: two tool results and a text share one user turn",
    alternates(parallel) &&
      resultIds(parallel).join() === "call_a,call_b" &&
      parallel[2].content[2]?.text === "thanks"
  );
  // A plain user turn between the call and its result: the result is not adjacent, so the pair
  // goes, and what is left still alternates.
  const gap = convert([
    { role: "user", content: "go" },
    { role: "assistant", content: "", tool_calls: [call("call_g")] },
    { role: "user", content: "wait" },
    { role: "tool", tool_call_id: "call_g", content: "late" },
  ]);
  check(
    "alternation: a result behind a plain user turn is not glued to the call",
    toolUseIdsOf(gap).length === 0 && resultIds(gap).length === 0 && alternates(gap),
    JSON.stringify(gap)
  );
  const cached = convert(
    [
      { role: "user", content: "find" },
      { role: "assistant", content: "", tool_calls: [call("call_c")] },
      { role: "tool", tool_call_id: "call_c", content: "r", cache_control: { type: "ephemeral" } },
      {
        role: "user",
        content: [{ type: "text", text: "go on", cache_control: { type: "ephemeral" } }],
      },
    ],
    { model: MODEL }
  );
  const tail = cached[cached.length - 1]?.content ?? [];
  check(
    "alternation: cache points survive the merge, each after its own block",
    alternates(cached) &&
      tail.filter((b: Json) => b.cachePoint).length === 2 &&
      tail[1]?.cachePoint &&
      tail[3]?.cachePoint,
    JSON.stringify(tail)
  );
}

// ---- tool ids -------------------------------------------------------------------------------
{
  const odd = "call:1/abc.def";
  const out = convert([
    { role: "user", content: "x" },
    { role: "assistant", content: "", tool_calls: [call(odd)] },
    { role: "tool", tool_call_id: odd, content: "r" },
  ]);
  const [use] = toolUseIdsOf(out);
  check(
    "ids: an id outside the pattern is normalized",
    typeof use === "string" && ID.test(use) && use.length <= 64,
    use
  );
  check("ids: its result carries the same id", resultIds(out)[0] === use);
  const again = convert([
    { role: "user", content: "x" },
    { role: "assistant", content: "", tool_calls: [call(odd)] },
    { role: "tool", tool_call_id: odd, content: "r" },
  ]);
  check(
    "ids: the mapping is stable across requests (prompt cache)",
    toolUseIdsOf(again)[0] === use
  );

  // An id that is already valid and equal to the normalized form of another one: both calls
  // must keep their own results.
  const collide = convert([
    { role: "user", content: "x" },
    { role: "assistant", content: "", tool_calls: [call(odd, "first")] },
    { role: "tool", tool_call_id: odd, content: "first result" },
    { role: "assistant", content: "", tool_calls: [call(use, "second")] },
    { role: "tool", tool_call_id: use, content: "second result" },
  ]);
  const uses = toolUseIdsOf(collide);
  check(
    "ids: a collision with a valid id gets a distinct id",
    uses.length === 2 &&
      uses[0] !== uses[1] &&
      uses.every((id: string) => ID.test(id) && id.length <= 64),
    JSON.stringify(uses)
  );
  check(
    "ids: each result still answers its own call",
    JSON.stringify(resultIds(collide)) === JSON.stringify(uses),
    JSON.stringify(resultIds(collide))
  );

  const long = `toolu_${"x".repeat(80)}#1`;
  const longOut = convert([
    { role: "user", content: "x" },
    { role: "assistant", content: "", tool_calls: [call(long)] },
    { role: "tool", tool_call_id: long, content: "r" },
  ]);
  check(
    "ids: a long invalid id is cut to Bedrock's length",
    toolUseIdsOf(longOut)[0]?.length <= 64 &&
      ID.test(toolUseIdsOf(longOut)[0]) &&
      resultIds(longOut)[0] === toolUseIdsOf(longOut)[0]
  );

  const blocks = convert([
    { role: "user", content: "x" },
    {
      role: "assistant",
      content: [{ type: "tool_use", id: odd, name: "lookup", input: { q: 1 } }],
    },
    { role: "user", content: [{ type: "tool_result", tool_use_id: odd, content: "r" }] },
  ]);
  check(
    "ids: Claude-style blocks map the same way",
    toolUseIdsOf(blocks)[0] === use && resultIds(blocks)[0] === use,
    JSON.stringify({ uses: toolUseIdsOf(blocks), results: resultIds(blocks) })
  );

  const empty = convert([
    { role: "user", content: "x" },
    {
      role: "assistant",
      content: [
        { type: "tool_use", id: "  ", name: "lookup", input: {} },
        { type: "text", text: "t" },
      ],
    },
    {
      role: "user",
      content: [
        { type: "tool_result", tool_use_id: "", content: "r" },
        { type: "text", text: "u" },
      ],
    },
  ]);
  check(
    "ids: a pair without an id is left out, the text stays",
    toolUseIdsOf(empty).length === 0 &&
      resultIds(empty).length === 0 &&
      JSON.stringify(empty).includes('"t"'),
    JSON.stringify(empty)
  );
  check(
    "ids: valid ids are not changed",
    toolUseIdsOf(
      convert([
        { role: "user", content: "x" },
        { role: "assistant", content: "", tool_calls: [call("toolu_01ABC-def_9")] },
        { role: "tool", tool_call_id: "toolu_01ABC-def_9", content: "r" },
      ])
    )[0] === "toolu_01ABC-def_9"
  );
}

// ---- a big history stays fast ---------------------------------------------------------------
{
  const history: unknown[] = [{ role: "user", content: "start" }];
  for (let i = 0; i < 500; i++) {
    history.push({ role: "assistant", content: "", tool_calls: [call(`call:${i}`)] });
    history.push({ role: "tool", tool_call_id: `call:${i}`, content: "r" });
    history.push({ role: "user", content: `next ${i}` });
    history.push({ role: "assistant", content: `ok ${i}` });
  }
  const t0 = performance.now();
  const out = convert(history);
  const ms = performance.now() - t0;
  check(
    `perf: 2,000 messages convert in ${ms.toFixed(1)} ms and alternate`,
    ms < 250 && alternates(out)
  );
}

write(failed === 0 ? "PASS  check-handoff-executors-services-bedrock" : `FAIL  ${failed} case(s)`);
process.exit(failed === 0 ? 0 : 1);
