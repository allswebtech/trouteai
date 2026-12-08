// The thinking length TRouteAI asks of Kiro (`<max_thinking_length>N`) per effort, and its bound:
// on Anthropic's own service thinking counts toward max_tokens, so the length never asks for more
// than the max_tokens Kiro is given leaves after room for the answer (1024 tokens). The effort
// ceiling stays as it was when max_tokens leaves room for it. A request whose last message holds
// tool results only (a step in the middle of an agent's turn) keeps the full length by default;
// a request without max_tokens is bounded by the model's own output window; a budget_tokens the
// client names is the length asked;
// with the opt-in TROUTEAI_KIRO_SHORT_TOOL_TURN=1 it asks a quarter of the effort's length, at
// least 4000 and at most 16000. Fake data only; no network.
// Run from the repository root:
//   sh tests/checks/run.sh check-kiro-thinking-length.mts
for (const level of ["log", "info", "debug", "warn"] as const) console[level] = () => {};
const { initTranslators, translateRequest } = await import("../../open-sse/translator/index.ts");
await initTranslators();

let failed = 0;
const check = (name: string, ok: boolean, detail = "") => {
  if (!ok) failed++;
  process.stdout.write(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}\n`);
};
type Json = Record<string, any>;
const CREDS = { providerSpecificData: { profileArn: "arn:aws:codewhisperer:us-east-1:000000000000:profile/TEST" } };
const MODEL = "claude-opus-5-5";

function sent(from: "claude" | "openai", effort: string, maxTokens?: number): Json {
  const body: Json =
    from === "claude"
      ? {
          model: MODEL,
          thinking: { type: "adaptive" },
          output_config: { effort },
          messages: [{ role: "user", content: [{ type: "text", text: "Fix the bug." }] }],
        }
      : { model: MODEL, reasoning_effort: effort, messages: [{ role: "user", content: "Fix the bug." }] };
  if (maxTokens !== undefined) body.max_tokens = maxTokens;
  return translateRequest(from, "kiro", MODEL, body, true, CREDS, "kiro") as Json;
}
function lengthOf(p: Json): number | null {
  const content = String(p?.conversationState?.currentMessage?.userInputMessage?.content ?? "");
  const m = content.match(/^<thinking_mode>enabled<\/thinking_mode><max_thinking_length>(\d+)<\/max_thinking_length>/);
  return m ? Number(m[1]) : null;
}

for (const from of ["claude", "openai"] as const) {
  // A max_tokens with room for the effort's ceiling: the ceiling is asked, as before.
  for (const [effort, want] of [
    ["low", 8000],
    ["medium", 16000],
    ["high", 32000],
    ["xhigh", 64000],
  ] as const) {
    const p = sent(from, effort, 128000);
    check(`${from}: ${effort} with max_tokens 128000 asks ${want}`, lengthOf(p) === want, `got ${lengthOf(p)}`);
  }
  // A max_tokens smaller than the ceiling: thinking gets what is left after 1024 for the answer.
  for (const [effort, maxTokens, want] of [
    ["xhigh", 64000, 62976],
    ["xhigh", 32000, 30976],
    ["high", 8000, 6976],
    ["medium", 16000, 14976],
  ] as const) {
    const p = sent(from, effort, maxTokens);
    const fields = p.additionalModelRequestFields;
    check(
      `${from}: ${effort} with max_tokens ${maxTokens} asks ${want}, below the max_tokens Kiro gets`,
      lengthOf(p) === want && lengthOf(p)! < fields?.max_tokens,
      `length ${lengthOf(p)}, max_tokens ${fields?.max_tokens}`
    );
  }
  // A tiny max_tokens: the length never falls below 1024 (the floor of Anthropic's budget).
  const tiny = sent(from, "xhigh", 1200);
  check(`${from}: xhigh with max_tokens 1200 asks 1024`, lengthOf(tiny) === 1024, `got ${lengthOf(tiny)}`);
}
// A continuation: the last message holds a tool result and nothing else.
const BASH = { name: "Bash", description: "Runs a command.", input_schema: { type: "object", properties: { command: { type: "string" } } } };
function continuation(from: "claude" | "openai", effort: string, maxTokens: number, personText = ""): Json {
  const body: Json =
    from === "claude"
      ? {
          model: MODEL,
          max_tokens: maxTokens,
          thinking: { type: "adaptive" },
          output_config: { effort },
          tools: [BASH],
          messages: [
            { role: "user", content: [{ type: "text", text: "Fix the bug." }] },
            { role: "assistant", content: [{ type: "tool_use", id: "toolu_1", name: "Bash", input: { command: "npm test" } }] },
            {
              role: "user",
              content: [
                { type: "tool_result", tool_use_id: "toolu_1", content: "1 failed" },
                ...(personText ? [{ type: "text", text: personText }] : []),
              ],
            },
          ],
        }
      : {
          model: MODEL,
          max_tokens: maxTokens,
          reasoning_effort: effort,
          tools: [{ type: "function", function: { name: "Bash", parameters: BASH.input_schema } }],
          messages: [
            { role: "user", content: "Fix the bug." },
            { role: "assistant", content: null, tool_calls: [{ id: "call_1", type: "function", function: { name: "Bash", arguments: '{"command":"npm test"}' } }] },
            { role: "tool", tool_call_id: "call_1", content: "1 failed" },
            ...(personText ? [{ role: "user", content: personText }] : []),
          ],
        };
  return translateRequest(from, "kiro", MODEL, body, true, CREDS, "kiro") as Json;
}
for (const from of ["claude", "openai"] as const) {
  // By default a tool-result turn gets the full length of its effort: never less than asked.
  delete process.env.TROUTEAI_KIRO_SHORT_TOOL_TURN;
  for (const [effort, want] of [
    ["low", 8000],
    ["medium", 16000],
    ["high", 32000],
    ["xhigh", 64000],
  ] as const) {
    const p = continuation(from, effort, 128000);
    check(`${from}: by default a tool-result turn at ${effort} asks ${want}`, lengthOf(p) === want, `got ${lengthOf(p)}`);
  }
  for (const value of ["0", "off", "", "maybe"]) {
    process.env.TROUTEAI_KIRO_SHORT_TOOL_TURN = value;
    const p = continuation(from, "xhigh", 128000);
    check(`${from}: TROUTEAI_KIRO_SHORT_TOOL_TURN=${value || "(empty)"} keeps the full length`, lengthOf(p) === 64000, `got ${lengthOf(p)}`);
  }
  // The opt-in: a quarter of the effort's length, at least 4000 and at most 16000.
  process.env.TROUTEAI_KIRO_SHORT_TOOL_TURN = "1";
  for (const [effort, want] of [
    ["low", 4000],
    ["medium", 4000],
    ["high", 8000],
    ["xhigh", 16000],
    ["max", 16000],
  ] as const) {
    const p = continuation(from, effort, 128000);
    check(`${from}: with the opt-in a tool-result turn at ${effort} asks ${want}`, lengthOf(p) === want, `got ${lengthOf(p)}`);
  }
  // The bound by max_tokens still applies (the Claude path raises a max_tokens below 32000 when
  // tools are present, so the forwarded value is what counts).
  const small = continuation(from, "xhigh", 8000);
  const forwarded = small.additionalModelRequestFields?.max_tokens;
  check(
    `${from}: with the opt-in a tool-result turn stays within the max_tokens Kiro gets`,
    lengthOf(small) === Math.min(16000, forwarded - 1024),
    `length ${lengthOf(small)}, max_tokens ${forwarded}`
  );
  const withWords = continuation(from, "xhigh", 128000, "Also check the tax file.");
  check(`${from}: with the opt-in, tool results with the person's words keep the full length`, lengthOf(withWords) === 64000, `got ${lengthOf(withWords)}`);
  process.env.TROUTEAI_KIRO_SHORT_TOOL_TURN = "yes";
  const yes = continuation(from, "xhigh", 128000);
  check(`${from}: TROUTEAI_KIRO_SHORT_TOOL_TURN=yes turns the cut on`, lengthOf(yes) === 16000, `got ${lengthOf(yes)}`);
  delete process.env.TROUTEAI_KIRO_SHORT_TOOL_TURN;
}

// No max_tokens from the client: thinking is bounded by the model's own output window (128000 on
// Opus 5.5), not by a hidden 32000 (xhigh asked 30976 and max 30976 before).
for (const from of ["claude", "openai"] as const) {
  for (const [effort, want] of [
    ["high", 32000],
    ["xhigh", 64000],
    ["max", 120000],
  ] as const) {
    const p = sent(from, effort);
    check(
      `${from}: ${effort} without max_tokens asks ${want}, within the model's window`,
      lengthOf(p) === want && p.additionalModelRequestFields?.max_tokens === 128000,
      `length ${lengthOf(p)}, max_tokens ${p.additionalModelRequestFields?.max_tokens}`
    );
  }
}
// A thinking budget the client names (thinking: enabled, budget_tokens) is the length asked,
// within the model's cap and the max_tokens; a named effort still wins over it.
function budgeted(from: "claude" | "openai", budget: number, maxTokens: number, effort = ""): Json {
  const body: Json = {
    model: MODEL,
    max_tokens: maxTokens,
    thinking: { type: "enabled", budget_tokens: budget },
    messages:
      from === "claude"
        ? [{ role: "user", content: [{ type: "text", text: "Fix the bug." }] }]
        : [{ role: "user", content: "Fix the bug." }],
  };
  if (effort) body.output_config = { effort };
  return translateRequest(from, "kiro", MODEL, body, true, CREDS, "kiro") as Json;
}
for (const from of ["claude", "openai"] as const) {
  for (const [budget, maxTokens, want] of [
    [100000, 128000, 100000],
    [64000, 128000, 64000],
    [20000, 64000, 20000],
    [2000, 64000, 2000],
    [200000, 128000, 120000],
    [100000, 50000, 48976],
  ] as const) {
    const p = budgeted(from, budget, maxTokens);
    check(`${from}: budget_tokens ${budget} with max_tokens ${maxTokens} asks ${want}`, lengthOf(p) === want, `got ${lengthOf(p)}`);
  }
  const named = budgeted(from, 100000, 128000, "medium");
  check(`${from}: a named effort wins over budget_tokens`, lengthOf(named) === 16000, `got ${lengthOf(named)}`);
}

// The effort sent to Kiro is untouched by the bound.
const p = sent("claude", "xhigh", 8000);
check(
  "the effort Kiro gets stays xhigh",
  p.additionalModelRequestFields?.output_config?.effort === "xhigh",
  JSON.stringify(p.additionalModelRequestFields?.output_config)
);

process.exit(failed ? 1 : 0);
