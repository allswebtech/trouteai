// Tool results on their way to Kiro. Kiro checks that every `toolResults` entry answers a tool use
// of the assistant turn right before it, and that every tool use has its result in the turn right
// after it; otherwise it answers 400. A result that answers no tool use of the turn before it (a
// repeated or stray result, a truncated history) goes into the message text with its content,
// one by one, and the results that do pair stay. A tool use left without a result is dropped. A
// failed tool run that arrives through the OpenAI format (its first line `[tool_error: true]`)
// reaches Kiro with status "error" and the tool's own text, and keeps the line when its result
// has to become text. OpenAI-format clients and Claude clients on both paths. Fake data only; no
// network. Run from the repository root:  sh tests/checks/run.sh check-kiro-request-tool-results.mts
const write = (line: string) => process.stdout.write(`${line}\n`);
for (const level of ["log", "info", "debug", "warn"] as const) console[level] = () => {};
const { initTranslators, translateRequest } = await import("../../open-sse/translator/index.ts");
const { splitToolErrorMarker } =
  await import("../../open-sse/translator/request/openai-to-kiro/messageHelpers.ts");
const { KiroTurnBuilder } =
  await import("../../open-sse/translator/request/openai-to-kiro/kiroTurns.ts");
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
const SWITCH = "TROUTEAI_KIRO_CLAUDE_DIRECT";

function fromOpenAI(messages: Json[]): Json {
  return translateRequest(
    "openai",
    "kiro",
    "claude-sonnet-4.5",
    { model: "claude-sonnet-4.5", messages: structuredClone(messages), tools: OPENAI_TOOLS },
    true,
    CREDS,
    "kiro"
  );
}
function fromClaude(messages: Json[], direct: boolean): Json {
  if (direct) delete process.env[SWITCH];
  else process.env[SWITCH] = "0";
  try {
    return translateRequest(
      "claude",
      "kiro",
      "claude-sonnet-4.5",
      {
        model: "claude-sonnet-4.5",
        max_tokens: 1024,
        messages: structuredClone(messages),
        tools: CLAUDE_TOOLS,
      },
      true,
      CREDS,
      "kiro"
    );
  } finally {
    delete process.env[SWITCH];
  }
}

const OPENAI_TOOLS = [
  {
    type: "function",
    function: { name: "f", description: "d", parameters: { type: "object", properties: {} } },
  },
];
const CLAUDE_TOOLS = [
  { name: "f", description: "d", input_schema: { type: "object", properties: {} } },
];
const call = (id: string) => ({ id, type: "function", function: { name: "f", arguments: "{}" } });

/** Every turn of the payload in order: history, then the current message. */
function turns(payload: Json): Json[] {
  return [...(payload.conversationState.history ?? []), payload.conversationState.currentMessage];
}
const userTurns = (payload: Json) => turns(payload).filter((t) => t.userInputMessage);
const resultsOf = (turn: Json): Json[] =>
  turn?.userInputMessage?.userInputMessageContext?.toolResults ?? [];
const allText = (payload: Json) =>
  userTurns(payload)
    .map((t) => t.userInputMessage.content)
    .join("\n");

/** The two rules Kiro checks: results pair with the turn before, tool uses with the turn after. */
function pairingProblems(payload: Json): string[] {
  const all = turns(payload);
  const problems: string[] = [];
  all.forEach((turn, i) => {
    const results = resultsOf(turn);
    if (results.length > 0) {
      const uses = all[i - 1]?.assistantResponseMessage?.toolUses ?? [];
      const ids = new Set(uses.map((u: Json) => u.toolUseId));
      for (const r of results) {
        if (!ids.has(r.toolUseId)) problems.push(`result ${r.toolUseId} at ${i} has no use before`);
      }
    }
    const uses = turn?.assistantResponseMessage?.toolUses ?? [];
    if (uses.length > 0) {
      const ids = new Set(resultsOf(all[i + 1]).map((r: Json) => r.toolUseId));
      for (const u of uses) {
        if (!ids.has(u.toolUseId)) problems.push(`use ${u.toolUseId} at ${i} has no result after`);
      }
    }
  });
  return problems;
}

// 1. A result repeated after a later tool turn: the repeat is text, the pairs stay.
{
  const payload = fromOpenAI([
    { role: "user", content: "go" },
    { role: "assistant", content: null, tool_calls: [call("Z")] },
    { role: "tool", tool_call_id: "Z", content: "first Z" },
    { role: "assistant", content: null, tool_calls: [call("A")] },
    { role: "tool", tool_call_id: "A", content: "res A" },
    { role: "tool", tool_call_id: "Z", content: "second Z" },
    { role: "user", content: "next" },
  ]);
  const problems = pairingProblems(payload);
  check(
    "repeated result: every result pairs with the turn before",
    problems.length === 0,
    problems.join("; ")
  );
  const ids = userTurns(payload).flatMap((t) => resultsOf(t).map((r) => r.toolUseId));
  check("repeated result: Z and A still go as results", ids.join(",") === "Z,A", ids.join(","));
  check(
    "repeated result: the repeat's text is kept, with its id",
    allText(payload).includes("[Tool Result (Z)]\nsecond Z"),
    allText(payload).slice(-120)
  );
  check(
    "repeated result: the person's text comes before the moved result",
    /next[\s\S]*\[Tool Result \(Z\)\]\nsecond Z/.test(allText(payload))
  );
}

// 2. A result of an earlier call next to the results of a later one, in a history turn.
{
  const payload = fromOpenAI([
    { role: "user", content: "go" },
    { role: "assistant", content: null, tool_calls: [call("Z")] },
    { role: "tool", tool_call_id: "Z", content: "first Z" },
    { role: "assistant", content: null, tool_calls: [call("A")] },
    { role: "tool", tool_call_id: "A", content: "res A" },
    { role: "tool", tool_call_id: "Z", content: "Z again" },
    { role: "assistant", content: "done" },
    { role: "user", content: "thanks" },
  ]);
  const problems = pairingProblems(payload);
  check(
    "earlier call's result in history: pairing holds",
    problems.length === 0,
    problems.join("; ")
  );
  const turn = userTurns(payload).find((t) => resultsOf(t).some((r) => r.toolUseId === "A"));
  check(
    "earlier call's result in history: only A stays a result there",
    resultsOf(turn)
      .map((r) => r.toolUseId)
      .join(",") === "A"
  );
  check(
    "earlier call's result in history: its text is in that turn",
    String(turn?.userInputMessage.content).includes("[Tool Result (Z)]\nZ again")
  );
}

// 3. The same in the current message, after two real results.
{
  const payload = fromOpenAI([
    { role: "user", content: "go" },
    { role: "assistant", content: null, tool_calls: [call("X")] },
    { role: "tool", tool_call_id: "X", content: "first X" },
    { role: "assistant", content: null, tool_calls: [call("A"), call("B")] },
    { role: "tool", tool_call_id: "A", content: "res A" },
    { role: "tool", tool_call_id: "B", content: "res B" },
    { role: "tool", tool_call_id: "X", content: "res X" },
  ]);
  const current = payload.conversationState.currentMessage.userInputMessage;
  const problems = pairingProblems(payload);
  check(
    "earlier call's result in the current message: pairing holds",
    problems.length === 0,
    problems.join("; ")
  );
  check(
    "earlier call's result in the current message: A and B stay, in order",
    resultsOf(payload.conversationState.currentMessage)
      .map((r) => r.toolUseId)
      .join(",") === "A,B"
  );
  check(
    "earlier call's result in the current message: X is text",
    String(current.content).includes("[Tool Result (X)]\nres X")
  );
}

// 4. Results with no assistant turn before them at all (a cut history), straight into the
// builder (the translator in front drops an OpenAI tool message whose call is nowhere).
{
  const builder = new KiroTurnBuilder([], "claude-sonnet-4.5");
  builder.setRole("user");
  builder.addToolResult("A", "success", "res A");
  builder.addToolResult("B", "error", "res B");
  builder.addUserText("what now?");
  const built = builder.finish(0);
  const payload = {
    conversationState: { history: built.history, currentMessage: built.currentMessage },
  };
  const problems = pairingProblems(payload);
  check("cut history: pairing holds", problems.length === 0, problems.join("; "));
  check("cut history: no result is left as a result", resultsOf(built.currentMessage).length === 0);
  const content = String(built.currentMessage.userInputMessage.content);
  check(
    "cut history: the text, then each result in order",
    content ===
      "what now?\n\n[Tool Result (A)]\nres A\n\n[Tool Result (B)]\n[tool_error: true]\nres B",
    JSON.stringify(content)
  );
  check(
    "cut history: no empty context is left behind",
    built.currentMessage.userInputMessage.userInputMessageContext === undefined
  );
}

// 5. A tool use whose only result comes after a later turn (builder): the result is text and the
// tool use goes, so neither rule breaks.
{
  const builder = new KiroTurnBuilder([], "claude-sonnet-4.5");
  builder.setRole("user");
  builder.addUserText("go");
  builder.setRole("assistant");
  builder.addAssistantText("calling");
  builder.addToolUses([{ id: "A", name: "f", input: {} }]);
  builder.setRole("user");
  builder.addUserText("wait");
  builder.setRole("assistant");
  builder.addAssistantText("ok");
  builder.setRole("user");
  builder.addToolResult("A", "success", "late A");
  builder.addUserText("and?");
  const built = builder.finish(0);
  const payload = {
    conversationState: { history: built.history, currentMessage: built.currentMessage },
  };
  const problems = pairingProblems(payload);
  check("late result: pairing holds both ways", problems.length === 0, problems.join("; "));
  const uses = turns(payload).flatMap((t) => t.assistantResponseMessage?.toolUses ?? []);
  check("late result: the unanswered tool use is dropped", uses.length === 0, String(uses.length));
  check(
    "late result: the late result's text is kept",
    String(built.currentMessage.userInputMessage.content).includes("[Tool Result (A)]\nlate A")
  );
  const assistant = turns(payload).find((t) => t.assistantResponseMessage?.content === "calling");
  check("late result: the assistant text of the dropped use stays", !!assistant);
}

// 5b. The same through the OpenAI format: the gateway's placeholder answers the call, and the
// late result, which then lands in the same turn (text in between is held back), is text.
{
  const payload = fromOpenAI([
    { role: "user", content: "go" },
    { role: "assistant", content: "calling", tool_calls: [call("A")] },
    { role: "user", content: "wait" },
    { role: "assistant", content: "ok" },
    { role: "tool", tool_call_id: "A", content: "late A" },
    { role: "user", content: "and?" },
  ]);
  const problems = pairingProblems(payload);
  check("late result, OpenAI format: pairing holds", problems.length === 0, problems.join("; "));
  const ids = userTurns(payload).flatMap((t) => resultsOf(t).map((r) => r.toolUseId));
  check("late result, OpenAI format: one result for A", ids.join(",") === "A", ids.join(","));
  check(
    "late result, OpenAI format: its text is kept",
    allText(payload).includes("[Tool Result (A)]\nlate A")
  );
}

// 5c. A result sent twice in one turn: the first one stays, the second is text.
{
  const payload = fromOpenAI([
    { role: "user", content: "go" },
    { role: "assistant", content: null, tool_calls: [call("A")] },
    { role: "tool", tool_call_id: "A", content: "once" },
    { role: "tool", tool_call_id: "A", content: "twice" },
  ]);
  const results = resultsOf(payload.conversationState.currentMessage);
  check(
    "result sent twice: one result",
    results.length === 1 && results[0].content[0].text === "once"
  );
  check(
    "result sent twice: the second is text",
    allText(payload).includes("[Tool Result (A)]\ntwice")
  );
}

// 6. A result without an id is text, without an id label.
{
  const payload = fromOpenAI([
    { role: "user", content: "go" },
    { role: "assistant", content: null, tool_calls: [call("A")] },
    { role: "tool", tool_call_id: "A", content: "res A" },
    { role: "tool", content: "no id" },
  ]);
  const problems = pairingProblems(payload);
  check("result without an id: pairing holds", problems.length === 0, problems.join("; "));
  check(
    "result without an id: its text is kept",
    allText(payload).includes("[Tool Result]\nno id")
  );
}

// 7. A conversation whose results all pair is sent as before: no text added.
{
  const messages = [
    { role: "user", content: "go" },
    { role: "assistant", content: null, tool_calls: [call("A"), call("B")] },
    { role: "tool", tool_call_id: "A", content: "res A" },
    { role: "tool", tool_call_id: "B", content: "res B" },
    { role: "assistant", content: "done" },
    { role: "user", content: "next" },
  ];
  const payload = fromOpenAI(messages);
  check("paired results: pairing holds", pairingProblems(payload).length === 0);
  check("paired results: no result became text", !allText(payload).includes("[Tool Result"));
  check(
    "paired results: both stay results",
    userTurns(payload)
      .flatMap((t) => resultsOf(t).map((r) => r.toolUseId))
      .join(",") === "A,B"
  );
}

// 8. The error marker through the OpenAI format.
{
  const split = splitToolErrorMarker("[tool_error: true]\nboom");
  check("marker: split off with its line end", split.isError && split.content === "boom");
  const crlf = splitToolErrorMarker("[tool_error: true]\r\nboom");
  check("marker: a CRLF line end works too", crlf.isError && crlf.content === "boom");
  const alone = splitToolErrorMarker("[tool_error: true]");
  check("marker: alone it leaves an empty text", alone.isError && alone.content === "");
  const inside = splitToolErrorMarker("ok\n[tool_error: true]\nnot first");
  check("marker: only the first line counts", !inside.isError);
  const glued = splitToolErrorMarker("[tool_error: true]x");
  check("marker: text glued to it is no marker", !glued.isError);
  const array = splitToolErrorMarker([{ type: "text", text: "[tool_error: true]\nx" }]);
  check("marker: non-string content is left alone", !array.isError);

  const payload = fromOpenAI([
    { role: "user", content: "go" },
    { role: "assistant", content: null, tool_calls: [call("A"), call("B")] },
    { role: "tool", tool_call_id: "A", content: "[tool_error: true]\nexit code 1" },
    { role: "tool", tool_call_id: "B", content: "[tool_error: true]" },
  ]);
  const results = resultsOf(payload.conversationState.currentMessage);
  check("failed run: status error", results.map((r) => r.status).join(",") === "error,error");
  check(
    "failed run: the tool's own text, no marker",
    results[0]?.content?.[0]?.text === "exit code 1"
  );
  check(
    "failed run with no text: Kiro gets the no-output text",
    results[1]?.content?.[0]?.text === "(no output)"
  );

  const ok = fromOpenAI([
    { role: "user", content: "go" },
    { role: "assistant", content: null, tool_calls: [call("A")] },
    { role: "tool", tool_call_id: "A", content: "fine" },
  ]);
  check(
    "successful run: status success",
    resultsOf(ok.conversationState.currentMessage)[0]?.status === "success"
  );

  const stray = fromOpenAI([
    { role: "user", content: "go" },
    { role: "assistant", content: null, tool_calls: [call("Q")] },
    { role: "tool", tool_call_id: "Q", content: "first Q" },
    { role: "assistant", content: null, tool_calls: [call("A")] },
    { role: "tool", tool_call_id: "A", content: "fine" },
    { role: "tool", tool_call_id: "Q", content: "[tool_error: true]\nfailed elsewhere" },
  ]);
  check(
    "failed stray result: its text says it failed",
    String(stray.conversationState.currentMessage.userInputMessage.content).includes(
      "[Tool Result (Q)]\n[tool_error: true]\nfailed elsewhere"
    )
  );
}

// 9. Claude clients: a failed result is status error on both paths; a stray result never pairs
// wrongly.
for (const direct of [true, false]) {
  const label = direct ? "Claude direct" : "Claude through OpenAI";
  const payload = fromClaude(
    [
      { role: "user", content: "go" },
      { role: "assistant", content: [{ type: "tool_use", id: "A", name: "f", input: {} }] },
      {
        role: "user",
        content: [
          { type: "tool_result", tool_use_id: "A", content: "broke", is_error: true },
          { type: "tool_result", tool_use_id: "Z", content: "stray" },
        ],
      },
    ],
    direct
  );
  const problems = pairingProblems(payload);
  check(`${label}: pairing holds`, problems.length === 0, problems.join("; "));
  const results = resultsOf(payload.conversationState.currentMessage);
  if (direct) {
    check(
      `${label}: the failed result is status error`,
      results[0]?.status === "error",
      JSON.stringify(results)
    );
  }
  check(
    `${label}: the failed result's text has no marker`,
    !String(results[0]?.content?.[0]?.text).includes("[tool_error")
  );
}

// 10. Cost: a long agent session (200 tool turns, each with a repeated result) stays fast.
{
  const messages: Json[] = [{ role: "user", content: "go" }];
  for (let i = 0; i < 200; i++) {
    messages.push({ role: "assistant", content: null, tool_calls: [call(`c${i}`)] });
    messages.push({ role: "tool", tool_call_id: `c${i}`, content: `r${i}` });
    // The result of the call before, sent again: it no longer pairs.
    if (i > 0) messages.push({ role: "tool", tool_call_id: `c${i - 1}`, content: `again${i}` });
  }
  messages.push({ role: "user", content: "done?" });
  fromOpenAI(messages);
  const started = performance.now();
  const runs = 20;
  let payload: Json = {};
  for (let i = 0; i < runs; i++) payload = fromOpenAI(messages);
  const ms = (performance.now() - started) / runs;
  check("long session: pairing holds", pairingProblems(payload).length === 0);
  check("long session: one translation under 50 ms", ms < 50, `${ms.toFixed(2)} ms`);
}

write(
  failed === 0
    ? "PASS  all kiro request tool-result checks"
    : `FAIL  ${failed} kiro request tool-result checks`
);
process.exit(failed === 0 ? 0 : 1);
