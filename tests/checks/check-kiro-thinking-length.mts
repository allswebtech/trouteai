// The thinking length TRouteAI asks of Kiro (`<max_thinking_length>N`) per effort, and its bound:
// on Anthropic's own service thinking counts toward max_tokens, so the length never asks for more
// than the max_tokens Kiro is given leaves after room for the answer (1024 tokens). The effort
// ceiling stays as it was when max_tokens leaves room for it. A request whose last message holds
// tool results only (a step in the middle of an agent's turn) asks a quarter of the effort's
// length, at least 4000 and at most 16000; the first request after the person's words keeps the
// full length. TROUTEAI_KIRO_SHORT_TOOL_TURN=0 switches that off. Fake data only; no network.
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
  for (const [effort, want] of [
    ["low", 4000],
    ["medium", 4000],
    ["high", 8000],
    ["xhigh", 16000],
    ["max", 16000],
  ] as const) {
    const p = continuation(from, effort, 128000);
    check(`${from}: a tool-result turn at ${effort} asks ${want}`, lengthOf(p) === want, `got ${lengthOf(p)}`);
  }
  // The bound by max_tokens still applies (the Claude path raises a max_tokens below 32000 when
  // tools are present, so the forwarded value is what counts).
  const small = continuation(from, "xhigh", 8000);
  const forwarded = small.additionalModelRequestFields?.max_tokens;
  check(
    `${from}: a tool-result turn stays within the max_tokens Kiro gets`,
    lengthOf(small) === Math.min(16000, forwarded - 1024),
    `length ${lengthOf(small)}, max_tokens ${forwarded}`
  );
  const withWords = continuation(from, "xhigh", 128000, "Also check the tax file.");
  check(`${from}: tool results with the person's words keep the full length`, lengthOf(withWords) === 64000, `got ${lengthOf(withWords)}`);
  process.env.TROUTEAI_KIRO_SHORT_TOOL_TURN = "0";
  const off = continuation(from, "xhigh", 128000);
  delete process.env.TROUTEAI_KIRO_SHORT_TOOL_TURN;
  check(`${from}: TROUTEAI_KIRO_SHORT_TOOL_TURN=0 keeps the full length`, lengthOf(off) === 64000, `got ${lengthOf(off)}`);
}

// The effort sent to Kiro is untouched by the bound.
const p = sent("claude", "xhigh", 8000);
check(
  "the effort Kiro gets stays xhigh",
  p.additionalModelRequestFields?.output_config?.effort === "xhigh",
  JSON.stringify(p.additionalModelRequestFields?.output_config)
);

process.exit(failed ? 1 : 0);
