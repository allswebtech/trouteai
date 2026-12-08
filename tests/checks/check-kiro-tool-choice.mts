// Kiro has no tool-choice field. What a client asks with Anthropic's `tool_choice` (any, tool,
// none) and `disable_parallel_tool_use`, or OpenAI's `tool_choice` and `parallel_tool_calls:
// false`, reaches the model as one plain instruction after the message (where the structured-
// output instruction goes): a forced tool and "any tool" ask for the call alone, with no text
// beside it, as the Messages API answers them; "auto" adds nothing, and so does a request without tools. Both Claude
// paths (direct and through the OpenAI format) and OpenAI-format clients. Fake data only; no
// network. Run from the repository root: sh tests/checks/run.sh check-kiro-tool-choice.mts
for (const level of ["log", "info", "debug", "warn"] as const) console[level] = () => {};
const { initTranslators, translateRequest } = await import("../../open-sse/translator/index.ts");
const { kiroToolName } = await import("../../open-sse/utils/kiroSanitizer.ts");
await initTranslators();

let failed = 0;
const check = (name: string, ok: boolean, detail = "") => {
  if (!ok) failed++;
  process.stdout.write(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}\n`);
};
type Json = Record<string, any>;
const CREDS = { providerSpecificData: { profileArn: "arn:aws:codewhisperer:us-east-1:000000000000:profile/TEST" } };
const SWITCH = "TROUTEAI_KIRO_CLAUDE_DIRECT";
const M = "claude-sonnet-5";
const LONG = "mcp__a_server_with_a_long_name__a_tool_with_an_even_longer_name_than_that";
const TOOLS = [
  { name: "Bash", description: "Run a command", input_schema: { type: "object", properties: { command: { type: "string" } }, required: ["command"] } },
  { name: LONG, description: "Long", input_schema: { type: "object", properties: {} } },
];
/** The current message's content after the date line, from a Claude request. */
function claude(extra: Json, direct: boolean, tools: unknown = TOOLS): string {
  if (direct) delete process.env[SWITCH];
  else process.env[SWITCH] = "0";
  try {
    const body = { model: M, max_tokens: 1000, tools, messages: [{ role: "user", content: "list the files" }], ...extra };
    const p = translateRequest("claude", "kiro", M, structuredClone(body), true, CREDS, "kiro");
    return String(p.conversationState.currentMessage.userInputMessage.content).replace(/^\[Context: Current date is [^\]]*\]\n\n/, "");
  } finally {
    delete process.env[SWITCH];
  }
}
function openai(extra: Json): string {
  const body = {
    model: M,
    tools: TOOLS.map((t) => ({ type: "function", function: { name: t.name, description: t.description, parameters: t.input_schema } })),
    messages: [{ role: "user", content: "list the files" }],
    ...extra,
  };
  const p = translateRequest("openai", "kiro", M, structuredClone(body), true, CREDS, "kiro");
  return String(p.conversationState.currentMessage.userInputMessage.content).replace(/^\[Context: Current date is [^\]]*\]\n\n/, "");
}

const Q = "list the files";
const short = kiroToolName(LONG);
const cases: Array<[string, Json, Json, string]> = [
  ["auto", { tool_choice: { type: "auto" } }, { tool_choice: "auto" }, Q],
  ["no tool_choice", {}, {}, Q],
  ["any tool", { tool_choice: { type: "any" } }, { tool_choice: "required" }, `${Q}\n\nReply with only a call to one or more of the available tools, with no text before or after it.`],
  ["a forced tool", { tool_choice: { type: "tool", name: "Bash" } }, { tool_choice: { type: "function", function: { name: "Bash" } } }, `${Q}\n\nReply with only a call to the tool Bash, with no text before or after it.`],
  ["a forced tool with a long name (its Kiro name)", { tool_choice: { type: "tool", name: LONG } }, { tool_choice: { type: "function", function: { name: LONG } } }, `${Q}\n\nReply with only a call to the tool ${short}, with no text before or after it.`],
  ["no tool", { tool_choice: { type: "none" } }, { tool_choice: "none" }, `${Q}\n\nDo not call any tool in this reply; answer in text only.`],
  ["one call at a time (auto)", { tool_choice: { type: "auto", disable_parallel_tool_use: true } }, { parallel_tool_calls: false }, `${Q}\n\nCall at most one tool in this reply.`],
  ["one call at a time (any)", { tool_choice: { type: "any", disable_parallel_tool_use: true } }, { tool_choice: "required", parallel_tool_calls: false }, `${Q}\n\nReply with only one call to one of the available tools, with no text before or after it.`],
  ["one call at a time (a forced tool)", { tool_choice: { type: "tool", name: "Bash", disable_parallel_tool_use: true } }, { tool_choice: { type: "function", function: { name: "Bash" } }, parallel_tool_calls: false }, `${Q}\n\nReply with only one call to the tool Bash, with no other tool call and no text before or after it.`],
];
for (const [name, claudeExtra, openaiExtra, want] of cases) {
  for (const direct of [true, false]) {
    const got = claude(claudeExtra, direct);
    check(`Claude client, ${direct ? "direct" : "switch off"}: ${name}`, got === want, JSON.stringify(got));
  }
  const got = openai(openaiExtra);
  check(`OpenAI-format client: ${name}`, got === want, JSON.stringify(got));
}
// Without tools a tool choice has nothing to choose from: no instruction.
{
  const got = claude({ tool_choice: { type: "none" } }, true, null);
  check("no tools: tool_choice none adds nothing", got === Q, JSON.stringify(got));
}
// Beside the structured-output instruction: the tool choice first, then the JSON instruction.
{
  const got = claude({ tool_choice: { type: "none" }, output_config: { format: { type: "json_schema", schema: { type: "object" } } } }, true);
  check(
    "with structured output: the tool-choice line, then the JSON instruction",
    got.startsWith(`${Q}\n\nDo not call any tool in this reply; answer in text only.\n\nReply with exactly one JSON value`),
    JSON.stringify(got.slice(0, 160))
  );
}

process.stdout.write(failed ? `${failed} failed\n` : "all passed\n");
process.exit(failed ? 1 : 0);
