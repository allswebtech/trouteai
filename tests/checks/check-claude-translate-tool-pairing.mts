// Tool results find their own call, and translation leaves the caller's body alone:
//   - ensureToolCallIds keeps a result's explicit id (results may come in any order), gives an
//     id-less result the next unanswered call of its turn, moves results to generated ids by id
//     (not position), and fills Claude-format tool_result ids without editing shared blocks;
//   - a call id reused in a later turn keeps both results, Claude -> OpenAI and OpenAI -> Claude,
//     and a result whose earlier twin was compacted away pairs with its own turn;
//   - ownMessages copies messages and tool calls; prepareClaudeRequest and translateRequest do
//     not edit the caller's messages, content arrays or blocks (cache marks, thinking blocks);
//   - the canonical top-level `effort` is not sent to OpenAI Chat targets;
//   - OpenAI -> Claude: a result of no call, or a repeated one, stays as labelled user content.
// No network: the helpers and translators are called directly.
// Run from the repository root:
//   DATA_DIR=$(mktemp -d) npx tsx --tsconfig tsconfig.json tests/checks/check-claude-translate-tool-pairing.mts
import { ensureToolCallIds } from "../../open-sse/translator/helpers/toolCallHelper.ts";
import { ownMessages } from "../../open-sse/translator/helpers/callerMessages.ts";
import { prepareClaudeRequest } from "../../open-sse/translator/helpers/claudeHelper.ts";
import { filterToOpenAIFormat } from "../../open-sse/translator/helpers/openaiHelper.ts";
import { claudeToOpenAIRequest } from "../../open-sse/translator/request/claude-to-openai.ts";
import { openaiToClaudeRequest } from "../../open-sse/translator/request/openai-to-claude.ts";
import { FORMATS } from "../../open-sse/translator/formats.ts";

const write = (line: string) => process.stdout.write(line + "\n");
for (const k of ["log", "info", "warn", "debug"] as const) console[k] = () => {};
const { initTranslators, translateRequest } = await import("../../open-sse/translator/index.ts");
initTranslators();

let failed = 0;
const check = (name: string, ok: boolean, detail = "") => {
  if (!ok) failed++;
  write(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`);
};

const call = (id: string | undefined, name = "read") => ({
  ...(id !== undefined ? { id } : {}),
  type: "function",
  function: { name, arguments: "{}" },
});
const tool = (id: string | undefined, content: string) => ({
  role: "tool",
  ...(id !== undefined ? { tool_call_id: id } : {}),
  content,
});

// --- ensureToolCallIds ------------------------------------------------------------------
{
  const body: any = {
    messages: [
      { role: "user", content: "go" },
      { role: "assistant", content: null, tool_calls: [call("a"), call("b")] },
      tool("b", "B"),
      tool("a", "A"),
    ],
  };
  ensureToolCallIds(body);
  check(
    "results in another order keep their own explicit ids",
    body.messages[2].tool_call_id === "b" && body.messages[3].tool_call_id === "a",
    `${body.messages[2].tool_call_id},${body.messages[3].tool_call_id}`
  );
}
{
  const body: any = {
    messages: [
      { role: "user", content: "go" },
      { role: "assistant", content: null, tool_calls: [call("a"), call("b")] },
      tool(undefined, "A?"),
      tool("a", "A"),
    ],
  };
  ensureToolCallIds(body);
  check(
    "an id-less result gets the call no named result took",
    body.messages[2].tool_call_id === "b" && body.messages[3].tool_call_id === "a",
    `${body.messages[2].tool_call_id},${body.messages[3].tool_call_id}`
  );
}
{
  const body: any = {
    messages: [
      { role: "user", content: "go" },
      { role: "assistant", content: null, tool_calls: [call(undefined), call("")] },
      tool(undefined, "1"),
      tool("  ", "2"),
    ],
  };
  ensureToolCallIds(body);
  const [c1, c2] = body.messages[1].tool_calls.map((tc: any) => tc.id);
  check(
    "missing call ids are generated and id-less results take them in order",
    c1 &&
      c2 &&
      c1 !== c2 &&
      body.messages[2].tool_call_id === c1 &&
      body.messages[3].tool_call_id === c2,
    JSON.stringify([c1, c2, body.messages[2].tool_call_id, body.messages[3].tool_call_id])
  );
}
{
  const body: any = {
    messages: [
      { role: "user", content: "go" },
      { role: "assistant", content: null, tool_calls: [call("a"), call("b")] },
      tool("b", "B"),
      tool("a", "A"),
      tool("zzz", "orphan"),
    ],
  };
  ensureToolCallIds(body, { use9CharId: true });
  const [ida, idb] = body.messages[1].tool_calls.map((tc: any) => tc.id);
  check(
    "9-char ids: each result moves to its own call's new id",
    /^[a-zA-Z0-9]{9}$/.test(ida) &&
      /^[a-zA-Z0-9]{9}$/.test(idb) &&
      body.messages[2].tool_call_id === idb &&
      body.messages[3].tool_call_id === ida,
    JSON.stringify([ida, idb, body.messages[2].tool_call_id, body.messages[3].tool_call_id])
  );
  check("a result of no call keeps its id", body.messages[4].tool_call_id === "zzz");
}
{
  const sharedResult = { type: "tool_result", content: "r" };
  const sharedUse = { type: "tool_use", name: "read", input: {} };
  const body: any = {
    messages: [
      { role: "user", content: [{ type: "text", text: "go" }] },
      {
        role: "assistant",
        content: [{ type: "tool_use", id: "t1", name: "read", input: {} }, sharedUse],
      },
      {
        role: "user",
        content: [{ type: "tool_result", tool_use_id: "t1", content: "one" }, sharedResult],
      },
    ],
  };
  ensureToolCallIds(body);
  const useId = body.messages[1].content[1].id;
  check(
    "Claude format: a tool_use without id gets one, an id-less tool_result takes it",
    typeof useId === "string" && useId !== "" && body.messages[2].content[1].tool_use_id === useId,
    JSON.stringify([useId, body.messages[2].content[1].tool_use_id])
  );
  check(
    "Claude format: the shared blocks are not edited",
    !("id" in sharedUse) && !("tool_use_id" in sharedResult)
  );
}
{
  const body: any = {
    messages: [
      { role: "user", content: "go" },
      { role: "assistant", content: null, tool_calls: [call("a")] },
      tool("a", "A"),
      { role: "assistant", content: null, tool_calls: [call("a")] },
      tool(undefined, "A2"),
    ],
  };
  ensureToolCallIds(body);
  check("a result is paired within its own turn only", body.messages[4].tool_call_id === "a");
}

{
  // A call sent without an id cannot be named by its result, so a result naming no call of the
  // turn (or naming none at all) answers it, in order; a named result keeps its own call.
  const body: any = {
    messages: [
      { role: "user", content: "go" },
      { role: "assistant", content: null, tool_calls: [call("a"), call(undefined), call("")] },
      tool("client-made-1", "second"),
      tool("a", "first"),
      tool(undefined, "third"),
    ],
  };
  ensureToolCallIds(body);
  const [ia, i2, i3] = body.messages[1].tool_calls.map((tc: any) => tc.id);
  check(
    "results of id-less calls pair with them in order, a named result keeps its call",
    ia === "a" &&
      body.messages[2].tool_call_id === i2 &&
      body.messages[3].tool_call_id === "a" &&
      body.messages[4].tool_call_id === i3,
    JSON.stringify([i2, i3, body.messages.slice(2).map((m: any) => m.tool_call_id)])
  );
  const skipped: any = {
    messages: [
      { role: "user", content: "go" },
      { role: "assistant", content: null, tool_calls: [call("a"), call("b"), call("c")] },
      tool("b", "B"),
      tool("c", "C"),
    ],
  };
  ensureToolCallIds(skipped);
  check(
    "a call with no result does not shift the others",
    skipped.messages[2].tool_call_id === "b" && skipped.messages[3].tool_call_id === "c"
  );
}

// --- Reused call ids across turns -------------------------------------------------------
const claudeHistory = (withFirstResult: boolean) => ({
  max_tokens: 100,
  messages: [
    { role: "user", content: [{ type: "text", text: "one" }] },
    { role: "assistant", content: [{ type: "tool_use", id: "call_0", name: "read", input: {} }] },
    ...(withFirstResult
      ? [
          {
            role: "user",
            content: [{ type: "tool_result", tool_use_id: "call_0", content: "first" }],
          },
        ]
      : [{ role: "user", content: [{ type: "text", text: "never mind" }] }]),
    { role: "assistant", content: [{ type: "tool_use", id: "call_0", name: "read", input: {} }] },
    { role: "user", content: [{ type: "tool_result", tool_use_id: "call_0", content: "second" }] },
  ],
});
{
  const out: any = claudeToOpenAIRequest("gpt-x", claudeHistory(true), false);
  const tools = out.messages.filter((m: any) => m.role === "tool").map((m: any) => m.content);
  check(
    "Claude -> OpenAI: both results of a reused id are kept, in their turns",
    JSON.stringify(tools) === JSON.stringify(["first", "second"]),
    JSON.stringify(tools)
  );
  const roles = out.messages.map((m: any) => m.role).join(",");
  check(
    "Claude -> OpenAI: each result follows its own call",
    roles === "user,assistant,tool,assistant,tool",
    roles
  );
}
{
  const out: any = claudeToOpenAIRequest("gpt-x", claudeHistory(false), false);
  const second = out.messages.findIndex((m: any) => m.role === "tool" && m.content === "second");
  check(
    "Claude -> OpenAI: with the first result gone, the second still answers the second call",
    second > 0 && out.messages[second - 1].role === "assistant" && second > 3,
    out.messages
      .map((m: any) => `${m.role}:${typeof m.content === "string" ? m.content : ""}`)
      .join(" | ")
  );
}
{
  const out: any = openaiToClaudeRequest(
    "claude-sonnet-4-5",
    {
      messages: [
        { role: "user", content: "one" },
        { role: "assistant", content: null, tool_calls: [call("call_0")] },
        tool("call_0", "first"),
        { role: "assistant", content: null, tool_calls: [call("call_0")] },
        tool("call_0", "second"),
      ],
    },
    false
  );
  const results = out.messages
    .flatMap((m: any) => m.content)
    .filter((b: any) => b.type === "tool_result")
    .map((b: any) => b.content);
  check(
    "OpenAI -> Claude: both results of a reused id are kept",
    JSON.stringify(results) === JSON.stringify(["first", "second"]),
    JSON.stringify(results)
  );
}

{
  // A result of no call (its call compacted away) and a repeated one: what the tool returned
  // stays in the prompt as labelled user content, images as image blocks, never serialized.
  const png = { url: "data:image/png;base64,aW1hZ2U=" };
  const out: any = openaiToClaudeRequest(
    "claude-sonnet-4-5",
    {
      messages: [
        { role: "user", content: "go" },
        { role: "assistant", content: null, tool_calls: [call("call_a")] },
        tool("call_a", "A"),
        tool("call_a", "A again"),
        {
          role: "tool",
          tool_call_id: "call_gone",
          content: [
            { type: "text", text: "old output" },
            { type: "image_url", image_url: png },
          ],
        },
        { role: "user", content: "next" },
      ],
    },
    false
  );
  const blocks = out.messages.flatMap((m: any) => (Array.isArray(m.content) ? m.content : []));
  const results = blocks.filter((b: any) => b.type === "tool_result");
  const texts = blocks.filter((b: any) => b.type === "text").map((b: any) => b.text);
  const wire = JSON.stringify(out.messages);
  check(
    "OpenAI -> Claude: one result per call, the repeat and the orphan kept as user text",
    results.length === 1 &&
      results[0].tool_use_id === "call_a" &&
      texts.some((t: string) => t.includes("call_a") && t.endsWith("A again")) &&
      texts.some((t: string) => t.includes("call_gone")) &&
      texts.includes("old output") &&
      texts.includes("next"),
    wire
  );
  check(
    "OpenAI -> Claude: an orphan's image stays an image block (no base64 in text)",
    blocks.some((b: any) => b.type === "image") &&
      !texts.some((t: string) => t.includes("aW1hZ2U=")),
    wire
  );
  check(
    "OpenAI -> Claude: the paired result comes right after its call",
    out.messages.findIndex(
      (m: any) => Array.isArray(m.content) && m.content.some((b: any) => b.type === "tool_result")
    ) ===
      out.messages.findIndex(
        (m: any) => Array.isArray(m.content) && m.content.some((b: any) => b.type === "tool_use")
      ) +
        1,
    wire
  );
}

// --- The caller's body is not edited ----------------------------------------------------
{
  const tc = call("a");
  const msg = { role: "assistant", content: null, tool_calls: [tc] };
  const body = { model: "m", messages: [msg] };
  const own: any = ownMessages(body);
  own.messages[0].tool_calls[0].function.arguments = "changed";
  own.messages[0].tool_call_id = "x";
  check(
    "ownMessages copies messages, tool calls and their function",
    tc.function.arguments === "{}" && !("tool_call_id" in msg) && own !== body
  );
  check(
    "ownMessages leaves a body without messages as it is",
    ownMessages({ input: "x" } as any).input === "x"
  );
}
// A Claude body whose translation rewrites messages (cache marks stripped and added, text after
// a tool call cut, thinking rewritten, string content turned into blocks), and a snapshot of
// the caller's message objects and content arrays, to show none of them is edited. Each call
// gets a shallow copy of the body, as each combo target does: the message objects are shared.
const editedClaudeBody = (): any => {
  const marked = { type: "text", text: "earlier", cache_control: { type: "ephemeral" } };
  return {
    model: "m",
    max_tokens: 100,
    messages: [
      { role: "user", content: [marked] },
      {
        role: "assistant",
        content: [
          { type: "thinking", thinking: "plan", signature: "sig" },
          { type: "text", text: "answer" },
          { type: "tool_use", id: "t1", name: "x", input: {} },
          { type: "text", text: "after the call" },
        ],
      },
      { role: "user", content: [{ type: "tool_result", tool_use_id: "t1", content: "ok" }] },
      { role: "user", content: "and a string turn" },
      { role: "assistant", content: "a string reply" },
      { role: "user", content: "last" },
    ],
  };
};
const callerSnapshot = (caller: any) => ({
  json: JSON.stringify(caller.messages),
  list: caller.messages,
  objects: [...caller.messages],
  contents: caller.messages.map((m: any) => m.content),
});
const callerUnchanged = (caller: any, snap: ReturnType<typeof callerSnapshot>) =>
  caller.messages === snap.list &&
  caller.messages.every(
    (m: any, i: number) => m === snap.objects[i] && m.content === snap.contents[i]
  ) &&
  JSON.stringify(caller.messages) === snap.json;
{
  const caller = editedClaudeBody();
  const snap = callerSnapshot(caller);
  prepareClaudeRequest({ ...caller }, "kimi-coding", false, "kimi-k3");
  const kimiOk = callerUnchanged(caller, snap);
  prepareClaudeRequest({ ...caller }, "glm", false, "glm-5.2");
  const glmOk = callerUnchanged(caller, snap);
  const sent: any = prepareClaudeRequest({ ...caller }, "claude", false, "claude-sonnet-4-5");
  check(
    "prepareClaudeRequest leaves the caller's messages, content arrays and blocks unchanged",
    kimiOk && glmOk && callerUnchanged(caller, snap),
    `kimi ${kimiOk}, glm ${glmOk}, ${JSON.stringify(caller.messages).slice(0, 200)}`
  );
  const sentAssistant = sent.messages.find((m: any) => m.role === "assistant");
  check(
    "prepareClaudeRequest still makes its edits on its own copy",
    sent.messages !== caller.messages &&
      !sentAssistant.content.some((b: any) => b.text === "after the call") &&
      sent.messages.some((m: any) =>
        (Array.isArray(m.content) ? m.content : []).some((b: any) => b.cache_control)
      ),
    JSON.stringify(sent.messages).slice(0, 300)
  );
}
{
  const caller = editedClaudeBody();
  const snap = callerSnapshot(caller);
  for (const [provider, model] of [
    ["claude", "claude-sonnet-4-5"],
    ["kimi-coding", "kimi-k3"],
  ]) {
    translateRequest(
      FORMATS.CLAUDE,
      FORMATS.CLAUDE,
      model,
      { ...caller },
      true,
      null,
      provider,
      null
    );
  }
  translateRequest(FORMATS.CLAUDE, FORMATS.OPENAI, "gpt-x", { ...caller }, true, null, "openai");
  check(
    "translateRequest (Claude to Claude and to OpenAI) leaves the caller's messages unchanged",
    callerUnchanged(caller, snap),
    JSON.stringify(caller.messages).slice(0, 200)
  );
}

// --- Canonical effort -------------------------------------------------------------------
{
  const out: any = filterToOpenAIFormat({
    model: "gpt-x",
    effort: "high",
    reasoning_effort: "high",
    messages: [{ role: "user", content: "hi" }],
  });
  check(
    "top-level effort is not sent to OpenAI Chat, reasoning_effort stays",
    !("effort" in out) && out.reasoning_effort === "high",
    JSON.stringify(Object.keys(out))
  );
}

write(failed ? `\n${failed} FAILED` : "\nall passed");
process.exit(failed ? 1 : 0);
