// The conversation history sent to a Claude-format provider:
//   - an Anthropic-compatible server that serves a non-Claude model gets no signed or redacted
//     thinking (Claude models there, and the Anthropic providers, keep it);
//   - a final assistant turn (a prefill) never ends in whitespace: the last text is trimmed, a
//     tail text block of only whitespace is removed, an emptied turn is dropped; a tool_use or
//     thinking tail is left alone; the caller's objects are not changed;
//   - an OpenAI-format request that replays tool calls but declares no tools declares each
//     called tool as a stub with tool_choice "none".
// No network: the helpers are called directly.
// Run from the repository root:
//   DATA_DIR=$(mktemp -d) npx tsx --tsconfig tsconfig.json tests/checks/check-claude-translate-history-shape.mts
import {
  normalizeClaudeFinalAssistantWhitespace,
  prepareClaudeRequest,
} from "../../open-sse/translator/helpers/claudeHelper.ts";
import { openaiToClaudeRequest } from "../../open-sse/translator/request/openai-to-claude.ts";

const write = (line: string) => process.stdout.write(line + "\n");
for (const k of ["log", "info", "warn", "debug"] as const) console[k] = () => {};

let failed = 0;
const check = (name: string, ok: boolean, detail = "") => {
  if (!ok) failed++;
  write(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`);
};

// --- Thinking on Anthropic-compatible servers -------------------------------------------
const history = () => ({
  max_tokens: 1000,
  messages: [
    { role: "user", content: [{ type: "text", text: "q1" }] },
    {
      role: "assistant",
      content: [
        { type: "thinking", thinking: "t1", signature: "sig-1" },
        { type: "text", text: "a1" },
      ],
    },
    { role: "user", content: [{ type: "text", text: "q2" }] },
    {
      role: "assistant",
      content: [
        { type: "redacted_thinking", data: "blob" },
        { type: "text", text: "a2" },
      ],
    },
    { role: "user", content: [{ type: "text", text: "q3" }] },
  ],
});
const thinkingCount = (body: any) =>
  body.messages
    .flatMap((m: any) => (Array.isArray(m.content) ? m.content : []))
    .filter((b: any) => b.type === "thinking" || b.type === "redacted_thinking").length;
{
  const out: any = prepareClaudeRequest(history(), "anthropic-compatible-glm", false, "glm-5.2");
  check(
    "compatible server with a non-Claude model: signed and redacted thinking dropped",
    thinkingCount(out) === 0,
    JSON.stringify(out.messages.map((m: any) => m.content))
  );
  check(
    "every turn keeps its text",
    out.messages.length === 5 &&
      out.messages[1].content[0]?.text === "a1" &&
      out.messages[3].content[0]?.text === "a2",
    String(out.messages.length)
  );
  const routed: any = prepareClaudeRequest(
    history(),
    "anthropic-compatible-x",
    false,
    "vendor/deepseek-v4"
  );
  check(
    "a vendor/ prefixed non-Claude id is matched on its last part",
    thinkingCount(routed) === 0
  );
}
for (const [provider, model] of [
  ["anthropic-compatible-relay", "claude-sonnet-4-5"],
  ["anthropic-compatible-relay", "kiro/claude-sonnet-4.5"],
  ["anthropic-compatible-relay", "us.anthropic.claude-opus-4-5"],
  ["anthropic", "glm-5.2"],
  ["claude", "claude-opus-4-5"],
]) {
  const out: any = prepareClaudeRequest(history(), provider, false, model);
  check(
    `${provider} + ${model}: thinking kept`,
    thinkingCount(out) === 2,
    String(thinkingCount(out))
  );
}
{
  const body: any = history();
  body.thinking = { type: "enabled", budget_tokens: 2048 };
  body.messages[3] = {
    role: "assistant",
    content: [
      { type: "thinking", thinking: "t2", signature: "sig-2" },
      { type: "tool_use", id: "toolu_1", name: "Read", input: {} },
    ],
  };
  body.messages[4] = {
    role: "user",
    content: [{ type: "tool_result", tool_use_id: "toolu_1", content: "ok" }],
  };
  const out: any = prepareClaudeRequest(body, "anthropic-compatible-glm", false, "glm-5.2");
  check(
    "manual thinking is switched off when the last tool turn lost its block",
    out.thinking === undefined && thinkingCount(out) === 0,
    JSON.stringify(out.thinking)
  );
}

// --- Final assistant whitespace ---------------------------------------------------------
{
  const msgs: any[] = [
    { role: "user", content: "hi" },
    {
      role: "assistant",
      content: [
        { type: "text", text: "Sure, " },
        { type: "text", text: " \n" },
      ],
    },
  ];
  const before = JSON.stringify(msgs);
  const out: any[] = normalizeClaudeFinalAssistantWhitespace(msgs);
  check(
    "a whitespace-only tail block is removed and the text before it trimmed",
    out.length === 2 && out[1].content.length === 1 && out[1].content[0].text === "Sure,",
    JSON.stringify(out[1])
  );
  check("the caller's messages are not changed", JSON.stringify(msgs) === before);
}
{
  const msgs: any[] = [
    { role: "user", content: "hi" },
    { role: "assistant", content: "Answer:  " },
  ];
  const out: any[] = normalizeClaudeFinalAssistantWhitespace(msgs);
  check("string content is trimmed", out[1].content === "Answer:", JSON.stringify(out[1].content));
}
{
  const msgs: any[] = [
    { role: "user", content: "hi" },
    { role: "assistant", content: [{ type: "text", text: "   " }] },
  ];
  const out: any[] = normalizeClaudeFinalAssistantWhitespace(msgs);
  check(
    "an assistant turn of only whitespace is dropped",
    out.length === 1 && out[0].role === "user"
  );
  const lone: any[] = [{ role: "assistant", content: "  " }];
  check(
    "a lone emptied turn is kept, the body never empties",
    normalizeClaudeFinalAssistantWhitespace(lone) === lone
  );
}
{
  const tool: any[] = [
    { role: "user", content: "hi" },
    {
      role: "assistant",
      content: [
        { type: "text", text: "Let me look. " },
        { type: "tool_use", id: "t1", name: "Read", input: {} },
      ],
    },
  ];
  check("a tool_use tail is left alone", normalizeClaudeFinalAssistantWhitespace(tool) === tool);
  const clean: any[] = [
    { role: "user", content: "hi" },
    { role: "assistant", content: [{ type: "text", text: "Fine." }] },
  ];
  check(
    "a clean tail returns the same array",
    normalizeClaudeFinalAssistantWhitespace(clean) === clean
  );
  const userLast: any[] = [{ role: "user", content: "hi  " }];
  check(
    "a user-last body is untouched",
    normalizeClaudeFinalAssistantWhitespace(userLast) === userLast
  );
}
{
  const body: any = {
    max_tokens: 100,
    messages: [
      { role: "user", content: [{ type: "text", text: "Write a poem" }] },
      {
        role: "assistant",
        content: [{ type: "text", text: "Roses \n", cache_control: { type: "ephemeral" } }],
      },
    ],
  };
  const out: any = prepareClaudeRequest(body, "claude", false, "claude-sonnet-4-5");
  const tail = out.messages[out.messages.length - 1];
  check(
    "prepareClaudeRequest trims the prefill (Anthropic path)",
    tail.role === "assistant" && tail.content[0].text === "Roses",
    JSON.stringify(tail.content)
  );
  const viaOpenAI: any = openaiToClaudeRequest(
    "claude-sonnet-4-5",
    {
      messages: [
        { role: "user", content: "Write" },
        { role: "assistant", content: "Roses  " },
      ],
    },
    false
  );
  const prepared: any = prepareClaudeRequest(viaOpenAI, "anthropic", false, "claude-sonnet-4-5");
  const last = prepared.messages[prepared.messages.length - 1];
  check(
    "an OpenAI client's prefill is trimmed on the way to Anthropic",
    last.role === "assistant" && last.content[0].text === "Roses",
    JSON.stringify(last.content)
  );
}

// --- Stub tools for replayed calls without declared tools -------------------------------
const replay = (extra: any = {}) => ({
  messages: [
    { role: "user", content: "read it" },
    {
      role: "assistant",
      content: null,
      tool_calls: [
        { id: "call_1", type: "function", function: { name: "read_file", arguments: "{}" } },
        { id: "call_2", type: "function", function: { name: "read_file", arguments: "{}" } },
        { id: "call_3", type: "function", function: { name: "grep", arguments: "{}" } },
      ],
    },
    { role: "tool", tool_call_id: "call_1", content: "a" },
    { role: "tool", tool_call_id: "call_2", content: "b" },
    { role: "tool", tool_call_id: "call_3", content: "c" },
    { role: "user", content: "summarise" },
  ],
  ...extra,
});
{
  const out: any = openaiToClaudeRequest("claude-sonnet-4-5", replay(), false);
  const names = (out.tools || []).map((t: any) => t.name).sort();
  check(
    "each called tool is declared once as a stub",
    JSON.stringify(names) === JSON.stringify(["proxy_grep", "proxy_read_file"]),
    JSON.stringify(names)
  );
  check(
    "tool_choice is none with stubs",
    out.tool_choice?.type === "none",
    JSON.stringify(out.tool_choice)
  );
  check(
    "stubs take an empty object schema",
    out.tools.every((t: any) => t.input_schema?.type === "object" && t.description)
  );
  const auto: any = openaiToClaudeRequest(
    "claude-sonnet-4-5",
    replay({ tool_choice: "auto" }),
    false
  );
  check("a client tool_choice without tools becomes none", auto.tool_choice?.type === "none");
}
{
  const declared: any = openaiToClaudeRequest(
    "claude-sonnet-4-5",
    replay({
      tools: [
        { type: "function", function: { name: "read_file", parameters: { type: "object" } } },
      ],
    }),
    false
  );
  check(
    "declared tools are left as they are (no stubs added)",
    declared.tools.length === 1 && declared.tool_choice === undefined,
    JSON.stringify(declared.tools.map((t: any) => t.name))
  );
  const plain: any = openaiToClaudeRequest(
    "claude-sonnet-4-5",
    { messages: [{ role: "user", content: "hi" }] },
    false
  );
  check("no tool history, no tools", plain.tools === undefined && plain.tool_choice === undefined);
  const bad: any = openaiToClaudeRequest(
    "claude-sonnet-4-5",
    {
      messages: [
        { role: "user", content: "x" },
        {
          role: "assistant",
          content: [{ type: "tool_use", id: "t1", name: "bad name!", input: {} }],
        },
        { role: "user", content: [{ type: "tool_result", tool_use_id: "t1", content: "r" }] },
      ],
    },
    false
  );
  check(
    "a name Anthropic would reject is not declared",
    bad.tools === undefined,
    JSON.stringify(bad.tools)
  );
}

write(failed ? `\n${failed} FAILED` : "\nall passed");
process.exit(failed ? 1 : 0);
