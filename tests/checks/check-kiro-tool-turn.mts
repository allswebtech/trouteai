// What Kiro's model receives as the "user message" of each kind of turn, and where the gateway's
// own lines sit in it: the thinking line
// (`<thinking_mode>enabled</thinking_mode><max_thinking_length>N</max_thinking_length>`) and the
// date line (`[Context: Current date is ... (UTC)]`, a time line before). A turn that carries only
// tool results has no words of the person: if that line is its only text, the model reads it as the person's
// message (seen on the real service: "the latest message is just a timestamp, not a new
// question"). So such a turn gets no time line; its content is the thinking line alone when the
// request asks for thinking (without it the real service thought on such a turn only 5 of 10
// times; with the line alone 5 of 5, on task), and "" when it does not. Turns with text keep both
// lines and the text. Claude clients on both paths and OpenAI-format clients. Fake data only; no
// network. Run from the repository root:  sh tests/checks/run.sh check-kiro-tool-turn.mts
const write = (line: string) => process.stdout.write(`${line}\n`);
for (const level of ["log", "info", "debug", "warn"] as const) console[level] = () => {};
const { initTranslators, translateRequest } = await import("../../open-sse/translator/index.ts");
await initTranslators();

let failed = 0;
const check = (name: string, ok: boolean, detail = "") => {
  if (!ok) failed++;
  write(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`);
};

type Json = Record<string, any>;
const CREDS = { providerSpecificData: { profileArn: "arn:aws:codewhisperer:us-east-1:000000000000:profile/TEST" } };
const SWITCH = "TROUTEAI_KIRO_CLAUDE_DIRECT";
function kiro(body: Json, direct: boolean): Json {
  if (direct) delete process.env[SWITCH];
  else process.env[SWITCH] = "0";
  try {
    return translateRequest("claude", "kiro", body.model, structuredClone(body), true, CREDS, "kiro");
  } finally {
    delete process.env[SWITCH];
  }
}
const current = (p: Json) => p.conversationState.currentMessage.userInputMessage;

const DIRECTIVE = /<thinking_mode>enabled<\/thinking_mode>(?:<max_thinking_length>\d+<\/max_thinking_length>)?/g;
const TIME_LINE = /\[Context: Current date is [^\]\n]*\]/g;
/** What is left of a content when the gateway's own lines and white space are taken out. */
const withoutGatewayLines = (content: string) =>
  content.replace(DIRECTIVE, "").replace(TIME_LINE, "").trim();

const TOOLS = [
  { name: "Bash", description: "Run a command", input_schema: { type: "object", properties: { command: { type: "string" } }, required: ["command"] } },
  { name: "Read", description: "Read a file", input_schema: { type: "object", properties: { file_path: { type: "string" } }, required: ["file_path"] } },
];
const request = (model: string, messages: Json[], extra: Json = {}): Json => ({
  model,
  max_tokens: 32000,
  stream: true,
  system: [{ type: "text", text: "You are Claude Code, Anthropic's official CLI for Claude." }],
  tools: TOOLS,
  thinking: { type: "adaptive" },
  output_config: { effort: "high" },
  messages,
  ...extra,
});
const FIRST = { role: "user", content: [{ type: "text", text: "List the files please" }] };
const CALLS = {
  role: "assistant",
  content: [
    { type: "text", text: "I'll list them." },
    { type: "tool_use", id: "toolu_A", name: "Bash", input: { command: "ls" } },
    { type: "tool_use", id: "toolu_B", name: "Read", input: { file_path: "/x" } },
  ],
};
const RESULTS = [
  { type: "tool_result", tool_use_id: "toolu_A", content: "a.txt\nb.txt" },
  { type: "tool_result", tool_use_id: "toolu_B", content: [{ type: "text", text: "file x body" }] },
];

for (const direct of [true, false]) {
  const path = direct ? "direct path" : "switch off";

  // A turn with the person's words: the words are there, after the gateway's lines.
  const first = current(kiro(request("claude-opus-5-5", [FIRST]), direct));
  check(
    `${path}: a first turn carries the person's words`,
    withoutGatewayLines(first.content) === "List the files please",
    JSON.stringify(first.content)
  );
  const both = current(
    kiro(request("claude-opus-5-5", [FIRST, CALLS, { role: "user", content: [...RESULTS, { type: "text", text: "and c.txt too" }] }]), direct)
  );
  check(
    `${path}: results with text carry the text and both results`,
    withoutGatewayLines(both.content) === "and c.txt too" &&
      both.userInputMessageContext?.toolResults?.length === 2,
    JSON.stringify(both.content)
  );

  // A turn of tool results only, the most common turn of an agent session.
  const LINE = /^<thinking_mode>enabled<\/thinking_mode><max_thinking_length>\d+<\/max_thinking_length>$/;
  const cases: Array<[string, Json, boolean]> = [
    ["thinking on (Opus 5.5, effort high)", request("claude-opus-5-5", [FIRST, CALLS, { role: "user", content: RESULTS }]), true],
    ["thinking off (Opus 5.5)", request("claude-opus-5-5", [FIRST, CALLS, { role: "user", content: RESULTS }], { thinking: { type: "disabled" }, output_config: undefined }), false],
    ["a model without the effort field (Haiku 4.5)", request("claude-haiku-4-5-20251001", [FIRST, CALLS, { role: "user", content: RESULTS }]), false],
    ["a conversation that ends on the tool call", request("claude-opus-5-5", [FIRST, CALLS]), true],
  ];
  for (const [name, body, thinking] of cases) {
    const message = current(kiro(body, direct));
    const results = message.userInputMessageContext?.toolResults;
    check(
      `${path}: tool results only, ${name}: both results reach Kiro`,
      Array.isArray(results) && results.length === 2
    );
    check(
      `${path}: tool results only, ${name}: no time line`,
      !/\[Context: Current date is/.test(message.content),
      JSON.stringify(message.content)
    );
    check(
      `${path}: tool results only, ${name}: ${thinking ? "the thinking line alone" : "an empty content"}`,
      thinking ? LINE.test(message.content) : message.content === "",
      JSON.stringify(message.content)
    );
  }
  // A gateway instruction is words of the turn: the time line stays with it.
  const json = current(
    kiro(request("claude-opus-5-5", [FIRST, CALLS, { role: "user", content: RESULTS }], { output_config: { effort: "high", format: { type: "json_object" } } }), direct)
  );
  check(
    `${path}: tool results with the JSON instruction keep the time line and the instruction`,
    /^<thinking_mode>[^\n]*\n\n\[Context: Current date is [^\]]*\]\n\nReply with exactly one JSON object/.test(json.content),
    JSON.stringify(json.content.slice(0, 160))
  );
}

// OpenAI-format clients share the rule.
{
  const p = translateRequest("openai", "kiro", "claude-opus-5-5", {
    model: "claude-opus-5-5",
    reasoning_effort: "high",
    tools: [{ type: "function", function: { name: "Bash", parameters: { type: "object", properties: {} } } }],
    messages: [
      { role: "user", content: "list" },
      { role: "assistant", content: "", tool_calls: [{ id: "call_1", type: "function", function: { name: "Bash", arguments: "{}" } }] },
      { role: "tool", tool_call_id: "call_1", content: "a.txt" },
    ],
  }, true, CREDS, "kiro");
  const content = current(p).content;
  check("OpenAI-format client: tool results only: the thinking line alone, no time line", /^<thinking_mode>enabled<\/thinking_mode><max_thinking_length>\d+<\/max_thinking_length>$/.test(content), JSON.stringify(content));
}

write(failed ? `${failed} failed` : "all passed");
process.exit(failed ? 1 : 0);
