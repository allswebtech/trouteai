// A buffered OpenAI-format answer keeps its reasoning byte for byte: the dots tool-call scrub
// trims, and it ran on every reasoning field, so a thought that ends in a space or a newline lost
// its last character (1359 of 1360 characters arrived). The scrub runs only when the reasoning
// holds a dots block, and then still removes it. And a Claude client gets an OpenAI-format
// step's reasoning as a thinking block unless it turned thinking off (a client that says nothing
// about thinking gets it, as before). In-process, no network. Run from the repository root:
//   DATA_DIR=$(mktemp -d) npx tsx --tsconfig tsconfig.json tests/checks/check-handlers-reasoning-bytes.mts
process.on("warning", () => {});
for (const k of ["log", "info", "warn", "debug", "error"] as const) console[k] = () => {};
const write = (line: string) => process.stdout.write(line + "\n");
let failed = 0;
const check = (name: string, ok: boolean, detail = "") => {
  if (!ok) failed++;
  write(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`);
};

const { sanitizeOpenAIResponse } = await import("../../open-sse/handlers/responseSanitizer.ts");

type Message = Record<string, unknown>;
function answer(message: Message): Message {
  const out = sanitizeOpenAIResponse({
    id: "chatcmpl-1",
    object: "chat.completion",
    created: 1,
    model: "m",
    choices: [{ index: 0, message: { role: "assistant", ...message }, finish_reason: "stop" }],
  }) as { choices: Array<{ message: Message }> };
  return out.choices[0].message;
}

const LONG = "I weigh the question. ".repeat(62); // 1364 characters, ends in a space
for (const [name, thought] of [
  ["ends in a space", "Let me think about this. "],
  ["ends in a newline", "First step.\nSecond step.\n"],
  ["ends in two newlines", "A plan.\n\n"],
  ["starts with spaces", "  indented thought"],
  ["three blank lines inside", "one\n\n\n\ntwo"],
  ["long, ends in a space", LONG],
] as const) {
  for (const key of ["reasoning_content", "reasoning"] as const) {
    const out = answer({ content: "The answer.", [key]: thought });
    check(
      `${key} that ${name} stays byte for byte`,
      out[key] === thought || out.reasoning_content === thought,
      JSON.stringify(out).slice(0, 200)
    );
  }
}

const block = '<dots_function_call>{"name":"search","arguments":{"q":"x"}}</dots_function_call>';
{
  const out = answer({ content: "The answer.", reasoning_content: `Before. ${block} After.` });
  const got = String(out.reasoning_content ?? "");
  check(
    "reasoning with a dots block: the block is removed, the text around it stays",
    !got.includes("dots_function_call") && got.includes("Before.") && got.includes("After."),
    JSON.stringify(got)
  );
}
{
  const out = answer({ content: "The answer.", reasoning_content: `${block}\n` });
  const got = out.reasoning_content;
  check(
    "reasoning that is only a dots block: nothing of the block is left",
    typeof got !== "string" || !got.includes("dots_function_call"),
    JSON.stringify(got)
  );
}
{
  const out = answer({ content: "The answer.", reasoning_content: "" });
  check(
    "empty reasoning does not throw and adds no text",
    !out.reasoning_content,
    JSON.stringify(out.reasoning_content)
  );
}
{
  const out = answer({ content: "The answer." });
  check("an answer without reasoning gets none", out.reasoning_content === undefined);
}

// A Claude client and an OpenAI-format step: the step's reasoning reaches the client as a
// thinking block unless the client turned thinking off. A client that says nothing about
// thinking is not one that turned it off.
const { claudeThinkingIntent } = await import("../../open-sse/utils/thinkingBudget.ts");
const { translateNonStreamingResponse } =
  await import("../../open-sse/handlers/responseTranslator.ts");
check("thinking intent: none said is undefined", claudeThinkingIntent({}) === undefined);
check("thinking intent: enabled", claudeThinkingIntent({ thinking: { type: "enabled" } }) === true);
check(
  "thinking intent: adaptive",
  claudeThinkingIntent({ thinking: { type: "adaptive" } }) === true
);
check(
  "thinking intent: disabled",
  claudeThinkingIntent({ thinking: { type: "disabled" } }) === false
);
check(
  "thinking intent: a malformed field is undefined",
  claudeThinkingIntent({ thinking: "x" }) === undefined
);
const THOUGHT = "I weigh the request step by step. ".repeat(40);
const chatAnswer = (content: string) => ({
  id: "chatcmpl-1",
  object: "chat.completion",
  created: 1,
  model: "m",
  choices: [
    {
      index: 0,
      message: { role: "assistant", content, reasoning_content: THOUGHT },
      finish_reason: "stop",
    },
  ],
  usage: { prompt_tokens: 5, completion_tokens: 9, total_tokens: 14 },
});
type ClaudeBlock = { type: string; thinking?: string; text?: string };
const blocks = (content: string, body: Record<string, unknown>) =>
  ((
    translateNonStreamingResponse(
      chatAnswer(content),
      "openai",
      "claude",
      null,
      null,
      claudeThinkingIntent(body)
    ) as { content?: ClaudeBlock[] }
  ).content ?? []) as ClaudeBlock[];
for (const [name, body] of [
  ["no thinking field", {}],
  ["thinking enabled", { thinking: { type: "enabled", budget_tokens: 1024 } }],
  ["thinking adaptive", { thinking: { type: "adaptive" } }],
] as const) {
  const out = blocks("Thought, then answered.", body);
  check(
    `Claude client, ${name}: the whole thinking arrives as a thinking block, then the text`,
    out[0]?.type === "thinking" &&
      out[0].thinking === THOUGHT &&
      out.some((b) => b.type === "text" && b.text === "Thought, then answered."),
    JSON.stringify(out.map((b) => b.type))
  );
}
{
  const out = blocks("Thought, then answered.", { thinking: { type: "disabled" } });
  check(
    "Claude client, thinking disabled: no thinking block, the text stays",
    !out.some((b) => b.type === "thinking") &&
      out.some((b) => b.type === "text" && b.text === "Thought, then answered."),
    JSON.stringify(out.map((b) => b.type))
  );
}
{
  const out = blocks("", { thinking: { type: "disabled" } });
  check(
    "Claude client, thinking disabled, an answer of only reasoning: it arrives as text",
    !out.some((b) => b.type === "thinking") && out.some((b) => b.text === THOUGHT),
    JSON.stringify(out.map((b) => b.type))
  );
}

write(failed === 0 ? "\nall passed" : `\n${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
