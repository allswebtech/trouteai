// OpenAI-format requests translated to Claude must keep a shape Anthropic accepts:
//   - a forced tool call (tool_choice "required" or a named function) drops extended thinking,
//     because Anthropic rejects the two together; "auto" and "none" keep it;
//   - `thinking: { type: "enabled" }` without a positive budget gets one (>= 1024);
//   - temperature is kept for the API-key `anthropic` provider and compatible servers, and when
//     thinking is "disabled"; the OAuth `claude` provider still drops it for 4.x Opus/Sonnet;
//   - an empty system or developer turn adds no empty system text block.
// No network: the request translator is called directly.
// Run from the repository root:
//   DATA_DIR=$(mktemp -d) npx tsx --tsconfig tsconfig.json tests/checks/check-claude-translate-thinking-shape.mts
import { openaiToClaudeRequest } from "../../open-sse/translator/request/openai-to-claude.ts";

const write = (line: string) => process.stdout.write(line + "\n");
for (const k of ["log", "info", "warn", "debug"] as const) console[k] = () => {};

let failed = 0;
const check = (name: string, ok: boolean, detail = "") => {
  if (!ok) failed++;
  write(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`);
};

const tools = [
  {
    type: "function",
    function: { name: "get_time", description: "", parameters: { type: "object", properties: {} } },
  },
];
const user = [{ role: "user", content: "hi" }];
const run = (model: string, body: any, provider?: string) =>
  openaiToClaudeRequest(
    model,
    { messages: user, ...body },
    false,
    provider ? { _provider: provider } : null
  ) as any;

// Forced tool choices drop thinking.
for (const tool_choice of [
  "required",
  { type: "function", function: { name: "get_time" } },
  { type: "tool", name: "get_time" },
]) {
  const out = run(
    "claude-sonnet-4-5",
    { tools, tool_choice, reasoning_effort: "medium" },
    "anthropic"
  );
  check(
    `forced tool_choice ${JSON.stringify(tool_choice)} drops thinking`,
    out.thinking === undefined && out.tool_choice?.type !== "auto",
    JSON.stringify({ thinking: out.thinking, tool_choice: out.tool_choice })
  );
}
{
  const out = run("claude-sonnet-4-5", {
    tools,
    tool_choice: { type: "function", function: { name: "get_time" } },
    thinking: { type: "enabled", budget_tokens: 4096 },
  });
  check(
    "an explicit thinking object is dropped too under a forced tool",
    out.thinking === undefined
  );
}
for (const tool_choice of ["auto", "none", { type: "auto" }]) {
  const out = run(
    "claude-sonnet-4-5",
    { tools, tool_choice, reasoning_effort: "medium" },
    "anthropic"
  );
  check(
    `tool_choice ${JSON.stringify(tool_choice)} keeps thinking`,
    out.thinking?.type === "enabled" && out.thinking.budget_tokens > 0,
    JSON.stringify(out.thinking)
  );
}
{
  const out = run("claude-sonnet-4-5", { tools, reasoning_effort: "medium" }, "anthropic");
  check("no tool_choice keeps thinking", out.thinking?.type === "enabled");
}

// `enabled` without a positive budget gets one, and max_tokens stays above it.
for (const thinking of [{ type: "enabled" }, { type: "enabled", budget_tokens: 0 }, {}]) {
  const out = run("claude-sonnet-4-5", { thinking, max_tokens: 4000 }, "anthropic");
  const budget = Number(out.thinking?.budget_tokens);
  check(
    `thinking ${JSON.stringify(thinking)} gets a positive budget below max_tokens`,
    out.thinking?.type === "enabled" && budget >= 1024 && out.max_tokens > budget,
    JSON.stringify({ thinking: out.thinking, max_tokens: out.max_tokens })
  );
}
{
  const out = run("claude-sonnet-4-5", {
    thinking: { type: "enabled", budget_tokens: 2048 },
    max_tokens: 4000,
  });
  check(
    "an explicit positive budget is kept",
    out.thinking?.budget_tokens === 2048,
    JSON.stringify(out.thinking)
  );
}
{
  const out = run("some-unknown-model", { thinking: { type: "enabled" }, max_tokens: 4000 });
  check(
    "an unknown model still gets the 1024 minimum",
    out.thinking?.budget_tokens >= 1024,
    JSON.stringify(out.thinking)
  );
}
{
  const out = run("claude-sonnet-4-5", { thinking: { type: "disabled" } }, "anthropic");
  check(
    "disabled thinking gets no budget",
    out.thinking?.type === "disabled" && out.thinking.budget_tokens === undefined
  );
}

// Temperature per provider.
{
  const api = run("claude-opus-4-5", { temperature: 0.3 }, "anthropic");
  check(
    "API-key anthropic keeps temperature on Opus 4.x",
    api.temperature === 0.3,
    String(api.temperature)
  );
  const compat = run("claude-sonnet-4-5", { temperature: 0.3 }, "anthropic-compatible-abc");
  check(
    "anthropic-compatible keeps temperature",
    compat.temperature === 0.3,
    String(compat.temperature)
  );
  const oauth = run("claude-opus-4-5", { temperature: 0.3 }, "claude");
  check("OAuth claude drops temperature on Opus 4.x", oauth.temperature === undefined);
  const none = run("claude-opus-4-5", { temperature: 0.3 });
  check("no provider (antigravity path) still drops it", none.temperature === undefined);
  const disabled = run(
    "claude-haiku-4-5",
    { temperature: 0.3, thinking: { type: "disabled" } },
    "anthropic"
  );
  check(
    "thinking disabled keeps temperature",
    disabled.temperature === 0.3,
    String(disabled.temperature)
  );
  const enabled = run(
    "claude-haiku-4-5",
    { temperature: 0.3, thinking: { type: "enabled", budget_tokens: 2048 } },
    "anthropic"
  );
  check("thinking enabled still drops temperature", enabled.temperature === undefined);
}

// Empty system turns.
{
  const out = openaiToClaudeRequest(
    "claude-sonnet-4-5",
    {
      messages: [
        { role: "system", content: "" },
        { role: "developer", content: [] },
        { role: "system", content: [{ type: "text", text: "" }] },
        { role: "user", content: "hi" },
      ],
    },
    false
  ) as any;
  check(
    "only empty system turns give no system field",
    out.system === undefined,
    JSON.stringify(out.system)
  );
  const mixed = openaiToClaudeRequest(
    "claude-sonnet-4-5",
    {
      messages: [
        { role: "system", content: "" },
        { role: "system", content: "Be brief." },
        { role: "user", content: "hi" },
      ],
    },
    false
  ) as any;
  const texts = (mixed.system || []).map((b: any) => b.text);
  check(
    "a real system turn is kept, the empty one adds nothing",
    texts.length === 1 && texts[0] === "Be brief.",
    JSON.stringify(texts)
  );
}

write(failed ? `\n${failed} FAILED` : "\nall passed");
process.exit(failed ? 1 : 0);
