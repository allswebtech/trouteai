// Claude Code's deferred MCP tools (`tool_addition` content blocks, inline-tools beta) reach
// every target: Anthropic-native targets keep the blocks, every other target gets the
// definitions in tools[] and no blocks (open-sse/translator/helpers/claudeDeferredTools.ts,
// called from translateRequest). No network. Run from the repository root:
//   DATA_DIR=$(mktemp -d) npx tsx --tsconfig tsconfig.json tests/checks/check-claude-translate-deferred-tools.mts
for (const level of ["log", "info", "debug", "warn"] as const) console[level] = () => {};
const { hoistToolAdditions, hoistDeferredToolsForTarget, acceptsInlineToolAdditions } =
  await import("../../open-sse/translator/helpers/claudeDeferredTools.ts");
const { initTranslators, translateRequest } = await import("../../open-sse/translator/index.ts");
initTranslators();

let failed = 0;
const check = (name: string, ok: boolean, detail = "") => {
  if (!ok) failed++;
  process.stdout.write(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}\n`);
};
const json = (v: unknown) => JSON.stringify(v);

const def = (name: string) => ({
  name,
  description: `the ${name} tool`,
  input_schema: { type: "object", properties: { q: { type: "string" } } },
});
const addition = (name: string) => ({
  type: "tool_addition",
  tool: { type: "tool_definition", definition: def(name) },
});
const reference = (name: string) => ({
  type: "tool_addition",
  tool: { type: "tool_reference", name },
});
const body = () => ({
  model: "claude-sonnet-4-5",
  max_tokens: 100,
  tools: [def("Read")],
  messages: [
    { role: "user", content: [{ type: "text", text: "hi" }] },
    { role: "assistant", content: [{ type: "text", text: "ok" }] },
    { role: "user", content: [addition("mcp__db__query"), addition("Read"), reference("mcp__x")] },
    { role: "user", content: [{ type: "text", text: "now query" }] },
  ],
});

{
  const input = body();
  const before = json(input);
  const out: any = hoistToolAdditions(input);
  check("the input body is not changed", json(input) === before);
  check(
    "a new definition joins tools[], a known name is not added twice",
    json(out.tools.map((t: any) => t.name)) === json(["Read", "mcp__db__query"]),
    json(out.tools.map((t: any) => t.name))
  );
  check("no tool_addition block is left", !json(out.messages).includes("tool_addition"));
  check(
    "a turn left empty is removed and the same-role neighbours stay apart from it",
    json(out.messages.map((m: any) => m.role)) === json(["user", "assistant", "user"]),
    json(out.messages.map((m: any) => m.role))
  );
  check("unchanged messages are the same objects", out.messages[0] === input.messages[0]);
}
{
  // An empty turn between two user turns: the two are merged so roles still alternate.
  const out: any = hoistToolAdditions({
    messages: [
      { role: "user", content: "first" },
      { role: "assistant", content: [addition("A")] },
      { role: "assistant", content: "second" },
    ],
  });
  check(
    "dropped turn: following same-role turns merge with the previous one",
    json(out.messages) ===
      json([
        { role: "user", content: "first" },
        { role: "assistant", content: "second" },
      ]),
    json(out.messages)
  );
  const merge: any = hoistToolAdditions({
    messages: [
      { role: "user", content: "a" },
      { role: "assistant", content: [addition("A")] },
      { role: "user", content: [{ type: "text", text: "b" }] },
    ],
  });
  check(
    "two user turns around a dropped turn become one",
    merge.messages.length === 1 &&
      json(merge.messages[0].content) ===
        json([
          { type: "text", text: "a" },
          { type: "text", text: "b" },
        ]),
    json(merge.messages)
  );
}
{
  const plain = { messages: [{ role: "user", content: "hi" }], tools: [] };
  check("a body without the blocks is returned as is", hoistToolAdditions(plain) === plain);
  const sys: any = hoistToolAdditions({
    system: [{ type: "text", text: "s" }, addition("FromSystem")],
    messages: [{ role: "user", content: "hi" }],
  });
  check(
    "blocks in the system array move too",
    json(sys.system) === json([{ type: "text", text: "s" }]) &&
      sys.tools?.[0]?.name === "FromSystem",
    json(sys)
  );
  const bad: any = hoistToolAdditions({
    messages: [
      {
        role: "user",
        content: [
          { type: "text", text: "x" },
          { type: "tool_addition" },
          { type: "tool_addition", tool: { definition: { name: "" } } },
          { type: "tool_addition", tool: { definition: [1] } },
          null,
        ],
      },
    ],
  });
  check(
    "malformed blocks are dropped without adding tools; other entries stay",
    !("tools" in bad) &&
      json(bad.messages[0].content) === json([{ type: "text", text: "x" }, null]),
    json(bad)
  );
  for (const v of [null, "x", { messages: "no" }]) {
    check(`a non-body ${json(v)} is returned as is`, hoistToolAdditions(v as any) === v);
  }
}
for (const [provider, want] of [
  ["claude", true],
  ["anthropic", true],
  ["anthropic-compatible-abc", true],
  ["minimax", false],
  ["kiro", false],
  [null, false],
] as const) {
  check(
    `acceptsInlineToolAdditions(${provider}) is ${want}`,
    acceptsInlineToolAdditions(provider) === want
  );
}
{
  const b = body();
  check(
    "Claude -> Claude on Anthropic keeps the blocks",
    hoistDeferredToolsForTarget(b, "claude") === b
  );
  check("Claude -> Claude elsewhere moves them", hoistDeferredToolsForTarget(b, "minimax") !== b);
}

// ── through translateRequest ─────────────────────────────────────────────────
{
  const out: any = translateRequest("claude", "openai", "gpt-x", body(), false, null, "openai");
  const names = (out.tools || []).map((t: any) => t.function?.name);
  check(
    "Claude -> OpenAI: the deferred tool is offered",
    names.includes("mcp__db__query"),
    json(names)
  );
  check(
    "Claude -> OpenAI: no notice for the blocks",
    !json(out.messages).includes("tool_addition"),
    json(out.messages).slice(0, 200)
  );
}
{
  const out: any = translateRequest(
    "claude",
    "kiro",
    "claude-sonnet-4.5",
    body(),
    true,
    {},
    "kiro"
  );
  const tools =
    out?.conversationState?.currentMessage?.userInputMessage?.userInputMessageContext?.tools || [];
  const names = tools.map((t: any) => t.toolSpecification?.name);
  check(
    "Claude -> Kiro: the deferred tool is offered",
    names.includes("mcp__db__query"),
    json(names)
  );
  check("Claude -> Kiro: no text for the blocks", !json(out).includes("tool_addition"));
}
{
  const out: any = translateRequest(
    "claude",
    "claude",
    "claude-sonnet-4-5",
    body(),
    false,
    null,
    "claude"
  );
  check("Claude -> Claude (Anthropic): blocks kept", json(out.messages).includes("tool_addition"));
}
{
  const n = 2000;
  const big = {
    messages: Array.from({ length: n }, (_, i) => ({
      role: i % 2 ? "assistant" : "user",
      content: [{ type: "text", text: "x" }],
    })),
  };
  const t = performance.now();
  for (let i = 0; i < 50; i++) hoistToolAdditions(big);
  const ms = (performance.now() - t) / 50;
  check(
    `a ${n}-message body without blocks is scanned fast`,
    hoistToolAdditions(big) === big && ms < 5,
    `${ms.toFixed(3)} ms`
  );
}

process.stdout.write(
  failed === 0 ? "PASS  all deferred tool checks\n" : `FAIL  ${failed} check(s)\n`
);
process.exit(failed === 0 ? 0 : 1);
