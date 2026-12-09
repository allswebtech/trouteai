// The "(empty)" filler in Kiro's history. The gateway writes "(empty)" for an earlier assistant
// turn that has no text (thinking and tool calls only, the usual agent step). The model copies it
// and starts writing "(empty)" as real text before its tool calls; the client then sends those
// blocks back as real text. Checked here:
// 1. an assistant text block that is exactly "(empty)" (trimmed) is not sent back, on the Claude
//    path (direct and through the OpenAI format) and on the OpenAI path;
// 2. the request is then byte for byte the one built from the same history without those blocks,
//    so Kiro's cached copy of the earlier turns does not change;
// 3. real text next to such a block stays, and "(empty)" inside a longer text stays;
// 4. TROUTEAI_KIRO_TOOL_TURN_TEXT (off by default) sets the content of a tool-use turn with no
//    text: unset keeps "(empty)", `none` sends "", another value is sent as it is; a turn with no
//    tool use (and the answer after the system prompt) keeps "(empty)" whatever it says.
// Fake data only; no network. Run from the repository root:
//   sh tests/checks/run.sh check-kiro-request-empty.mts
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
const CREDS = {
  providerSpecificData: { profileArn: "arn:aws:codewhisperer:us-east-1:000000000000:profile/TEST" },
};
const DIRECT = "TROUTEAI_KIRO_CLAUDE_DIRECT";
const TURN_TEXT = "TROUTEAI_KIRO_TOOL_TURN_TEXT";
const MODEL = "claude-sonnet-5";

/** A Claude request through the direct path (`direct`) or through the OpenAI format. */
function claudeKiro(body: Json, direct: boolean): Json {
  if (direct) delete process.env[DIRECT];
  else process.env[DIRECT] = "0";
  try {
    return translateRequest("claude", "kiro", MODEL, structuredClone(body), true, CREDS, "kiro");
  } finally {
    delete process.env[DIRECT];
  }
}
function openaiKiro(body: Json): Json {
  return translateRequest("openai", "kiro", MODEL, structuredClone(body), true, CREDS, "kiro");
}
const history = (p: Json): Json[] => p.conversationState.history;
const assistantTexts = (p: Json): string[] =>
  history(p)
    .filter((h) => h.assistantResponseMessage)
    .map((h) => h.assistantResponseMessage.content);
const withTool = (p: Json, id: string): Json | undefined =>
  history(p).find((h) =>
    h.assistantResponseMessage?.toolUses?.some((u: Json) => u.toolUseId === id)
  )?.assistantResponseMessage;
const wire = (p: Json) => JSON.stringify(p);

const TOOLS = [
  {
    name: "Bash",
    description: "Run a command",
    input_schema: {
      type: "object",
      properties: { command: { type: "string" } },
      required: ["command"],
    },
  },
];
const OPENAI_TOOLS = [
  {
    type: "function",
    function: {
      name: "Bash",
      description: "Run a command",
      parameters: {
        type: "object",
        properties: { command: { type: "string" } },
        required: ["command"],
      },
    },
  },
];

const call = (id: string, command: string) => ({
  type: "tool_use",
  id,
  name: "Bash",
  input: { command },
});
const result = (id: string, text: string) => ({
  type: "tool_result",
  tool_use_id: id,
  content: text,
});

/** A Claude Code session; `filler` decides what each assistant step's text blocks are. */
function claudeSession(filler: (step: number) => Json[]): Json {
  const messages: Json[] = [{ role: "user", content: [{ type: "text", text: "List the files" }] }];
  for (let step = 1; step <= 3; step++) {
    messages.push({
      role: "assistant",
      content: [...filler(step), call(`toolu_${step}`, `ls ${step}`)],
    });
    messages.push({ role: "user", content: [result(`toolu_${step}`, `file${step}.txt`)] });
  }
  return {
    model: MODEL,
    max_tokens: 4000,
    stream: true,
    system: [{ type: "text", text: "You are a helpful agent." }],
    tools: TOOLS,
    messages,
  };
}
const EMPTY = (text = "(empty)") => ({ type: "text", text });

// 1 + 2: the Claude path, direct and through the OpenAI format.
for (const direct of [true, false]) {
  const path = direct ? "Claude direct" : "Claude via OpenAI";
  const clean = claudeKiro(
    claudeSession(() => []),
    direct
  );
  const copied = claudeKiro(
    claudeSession(() => [EMPTY()]),
    direct
  );
  const padded = claudeKiro(
    claudeSession(() => [EMPTY("  (empty)\n")]),
    direct
  );
  const doubled = claudeKiro(
    claudeSession(() => [EMPTY(), EMPTY()]),
    direct
  );
  check(
    `${path}: a tool turn with no text still gets the filler`,
    withTool(clean, "toolu_1")?.content === "(empty)",
    JSON.stringify(withTool(clean, "toolu_1")?.content)
  );
  check(
    `${path}: copied "(empty)" blocks are not sent back (request unchanged)`,
    wire(copied) === wire(clean)
  );
  check(`${path}: "(empty)" with spaces and newline is dropped too`, wire(padded) === wire(clean));
  check(`${path}: two "(empty)" blocks in one turn are dropped`, wire(doubled) === wire(clean));
  check(
    `${path}: no assistant turn reads "(empty)\\n(empty)"`,
    assistantTexts(copied).every((t) => !/\(empty\)\s+\(empty\)/.test(t)),
    JSON.stringify(assistantTexts(copied))
  );

  // 3: real text stays; "(empty)" inside longer text stays.
  const mixed = claudeKiro(
    claudeSession((s) => (s === 2 ? [EMPTY(), EMPTY("Now run it.")] : [])),
    direct
  );
  check(
    `${path}: real text next to a "(empty)" block stays alone`,
    withTool(mixed, "toolu_2")?.content === "Now run it.",
    JSON.stringify(withTool(mixed, "toolu_2")?.content)
  );
  const inside = claudeKiro(
    claudeSession((s) => (s === 3 ? [EMPTY("The file was (empty) before.")] : [])),
    direct
  );
  check(
    `${path}: "(empty)" inside a longer text is kept`,
    withTool(inside, "toolu_3")?.content === "The file was (empty) before.",
    JSON.stringify(withTool(inside, "toolu_3")?.content)
  );

  // An assistant text turn (no tool use) that is only "(empty)": the same filler as no text.
  const textOnly = (text: string | null) => ({
    model: MODEL,
    max_tokens: 4000,
    stream: true,
    messages: [
      { role: "user", content: "Hi" },
      { role: "assistant", content: text === null ? [] : [EMPTY(text)] },
      { role: "user", content: "Go on" },
    ],
  });
  check(
    `${path}: a text turn of only "(empty)" equals a turn with no text`,
    wire(claudeKiro(textOnly("(empty)"), direct)) === wire(claudeKiro(textOnly(null), direct))
  );
  const stringContent = {
    ...textOnly(null),
    messages: [
      { role: "user", content: "Hi" },
      { role: "assistant", content: "(empty)" },
      { role: "user", content: "Go on" },
    ],
  };
  check(
    `${path}: string content "(empty)" equals a turn with no text`,
    wire(claudeKiro(stringContent, direct)) === wire(claudeKiro(textOnly(null), direct))
  );
}

// The OpenAI path.
function openaiSession(text: (step: number) => unknown): Json {
  const messages: Json[] = [
    { role: "system", content: "You are a helpful agent." },
    { role: "user", content: "List the files" },
  ];
  for (let step = 1; step <= 3; step++) {
    const id = `call_${step}`;
    messages.push({
      role: "assistant",
      content: text(step),
      tool_calls: [
        { id, type: "function", function: { name: "Bash", arguments: `{"command":"ls ${step}"}` } },
      ],
    });
    messages.push({ role: "tool", tool_call_id: id, content: `file${step}.txt` });
  }
  return { model: MODEL, stream: true, tools: OPENAI_TOOLS, messages };
}
{
  const clean = openaiKiro(openaiSession(() => null));
  check(
    'OpenAI: string content "(empty)" is not sent back (request unchanged)',
    wire(openaiKiro(openaiSession(() => "(empty)"))) === wire(clean)
  );
  check(
    'OpenAI: a text part "(empty)" is not sent back (request unchanged)',
    wire(openaiKiro(openaiSession(() => [{ type: "text", text: " (empty) " }]))) === wire(clean)
  );
  const mixed = openaiKiro(
    openaiSession((s) =>
      s === 1
        ? [
            { type: "text", text: "(empty)" },
            { type: "text", text: "Checking." },
          ]
        : null
    )
  );
  check(
    'OpenAI: real text next to a "(empty)" part stays alone',
    withTool(mixed, "call_1")?.content === "Checking.",
    JSON.stringify(withTool(mixed, "call_1")?.content)
  );
  check(
    'OpenAI: "(empty)" inside a longer text is kept',
    withTool(openaiKiro(openaiSession((s) => (s === 2 ? "Was (empty)." : null))), "call_2")
      ?.content === "Was (empty)."
  );
  // Text between two results of one tool turn that is only "(empty)" adds no assistant turn.
  const parallel = (between: string) => ({
    model: MODEL,
    stream: true,
    tools: OPENAI_TOOLS,
    messages: [
      { role: "user", content: "Two at once" },
      {
        role: "assistant",
        content: null,
        tool_calls: [
          { id: "a", type: "function", function: { name: "Bash", arguments: '{"command":"ls"}' } },
          { id: "b", type: "function", function: { name: "Bash", arguments: '{"command":"pwd"}' } },
        ],
      },
      { role: "tool", tool_call_id: "a", content: "x" },
      { role: "assistant", content: between },
      { role: "tool", tool_call_id: "b", content: "y" },
      { role: "user", content: "Thanks" },
    ],
  });
  check(
    'OpenAI: "(empty)" between two results of one tool turn is like no text there',
    wire(openaiKiro(parallel("(empty)"))) === wire(openaiKiro(parallel("")))
  );
  check(
    "OpenAI: real text between two results of one tool turn still follows the results",
    assistantTexts(openaiKiro(parallel("Half done."))).includes("Half done.")
  );
}

// 4: the tool-turn text switch (off by default).
function withSwitch<T>(value: string | undefined, run: () => T): T {
  if (value === undefined) delete process.env[TURN_TEXT];
  else process.env[TURN_TEXT] = value;
  try {
    return run();
  } finally {
    delete process.env[TURN_TEXT];
  }
}
for (const direct of [true, false]) {
  const path = direct ? "Claude direct" : "Claude via OpenAI";
  const session = claudeSession(() => []);
  const unset = withSwitch(undefined, () => claudeKiro(session, direct));
  const empty = withSwitch("none", () => claudeKiro(session, direct));
  const custom = withSwitch("Running a tool.", () => claudeKiro(session, direct));
  const blank = withSwitch("   ", () => claudeKiro(session, direct));
  const tooLong = withSwitch("x".repeat(41), () => claudeKiro(session, direct));
  check(
    `${path}: switch unset keeps "(empty)" on tool turns`,
    withTool(unset, "toolu_2")?.content === "(empty)"
  );
  check(
    `${path}: switch "none" sends an empty content on tool turns`,
    [1, 2, 3].every((s) => withTool(empty, `toolu_${s}`)?.content === ""),
    JSON.stringify(assistantTexts(empty))
  );
  check(
    `${path}: switch "none" keeps "(empty)" as the answer after the system prompt`,
    history(empty)[1]?.assistantResponseMessage?.content === "(empty)" &&
      !history(empty)[1]?.assistantResponseMessage?.toolUses,
    JSON.stringify(history(empty)[1])
  );
  check(
    `${path}: a custom value is sent as it is`,
    withTool(custom, "toolu_3")?.content === "Running a tool."
  );
  check(`${path}: a blank value is the default`, wire(blank) === wire(unset));
  check(`${path}: a value over 40 characters is the default`, wire(tooLong) === wire(unset));
  check(
    `${path}: the switch leaves the user turns and the conversation id alone`,
    JSON.stringify(history(empty).filter((h) => h.userInputMessage)) ===
      JSON.stringify(history(unset).filter((h) => h.userInputMessage)) &&
      empty.conversationState.conversationId === unset.conversationState.conversationId
  );
  // Real text on a tool turn is never replaced.
  const texted = withSwitch("none", () =>
    claudeKiro(
      claudeSession((s) => (s === 1 ? [EMPTY("Let me look.")] : [])),
      direct
    )
  );
  check(
    `${path}: switch "none" keeps real text`,
    withTool(texted, "toolu_1")?.content === "Let me look."
  );
}
{
  // A tool use that no result answers is dropped (requests that lost a result before the
  // translators fill one in): its turn needs text again. Built on the turn builder directly.
  const { KiroTurnBuilder } =
    await import("../../open-sse/translator/request/openai-to-kiro/kiroTurns.ts");
  const built = withSwitch("none", () => {
    const builder = new KiroTurnBuilder(OPENAI_TOOLS, MODEL);
    builder.setRole("user");
    builder.addUserText("Run it");
    builder.setRole("assistant");
    builder.addToolUses([{ id: "lost", name: "Bash", input: {} }]);
    builder.setRole("user");
    builder.addUserText("Never mind");
    return builder.finish(0);
  });
  const turn = built.history.find(
    (h: Json) => h.assistantResponseMessage
  )?.assistantResponseMessage;
  check(
    'Builder: switch "none", a tool turn whose tool use is dropped gets "(empty)" back',
    turn?.content === "(empty)" && !turn?.toolUses,
    JSON.stringify(turn)
  );
  const openaiNone = withSwitch("none", () => openaiKiro(openaiSession(() => null)));
  check(
    'OpenAI: switch "none" sends an empty content on tool turns',
    [1, 2, 3].every((s) => withTool(openaiNone, `call_${s}`)?.content === ""),
    JSON.stringify(assistantTexts(openaiNone))
  );
}

write(failed === 0 ? "PASS  all" : `FAIL  ${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
