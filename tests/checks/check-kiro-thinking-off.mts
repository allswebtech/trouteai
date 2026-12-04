// Claude Code with thinking switched off (MAX_THINKING_TOKENS=0, and every session-title helper
// call) sends `thinking: {type: "disabled"}` TOGETHER WITH `output_config: {effort: "high"}`
// (measured with Claude Code 2.1.333). The Messages API then answers without thinking; Kiro must
// not be asked for it, on both Kiro paths (direct and through the OpenAI format): a disabled
// thinking wins over any effort. The other kinds keep what they ask for. Fake data only; no
// network. Run from the repository root: sh tests/checks/run.sh check-kiro-thinking-off.mts
for (const level of ["log", "info", "debug", "warn"] as const) console[level] = () => {};
const { initTranslators, translateRequest } = await import("../../open-sse/translator/index.ts");
await initTranslators?.();
let failed = 0;
const check = (name: string, ok: boolean, detail = "") => {
  if (!ok) failed++;
  process.stdout.write(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}\n`);
};
const CREDS = { providerSpecificData: { profileArn: "arn:aws:codewhisperer:us-east-1:000000000000:profile/TEST" } };
const cases: Array<[string, Record<string, unknown>]> = [
  [
    "main turn, thinking off (MAX_THINKING_TOKENS=0)",
    { model: "claude-sonnet-5", max_tokens: 64000, thinking: { type: "disabled" }, output_config: { effort: "high" }, messages: [{ role: "user", content: "hello" }] },
  ],
  [
    "session-title helper (structured output, thinking off)",
    {
      model: "claude-sonnet-5",
      max_tokens: 64000,
      thinking: { type: "disabled" },
      output_config: { effort: "high", format: { type: "json_schema", schema: { type: "object", properties: { title: { type: "string" } }, required: ["title"], additionalProperties: false } } },
      system: [{ type: "text", text: "You are naming a coding session." }],
      messages: [{ role: "user", content: [{ type: "text", text: "<session>\nfix the build\n</session>" }] }],
    },
  ],
];
for (const direct of ["1", "0"]) {
  process.env.TROUTEAI_KIRO_CLAUDE_DIRECT = direct;
  for (const [name, body] of cases) {
    const p = JSON.parse(JSON.stringify(translateRequest("claude", "kiro", "claude-sonnet-5", structuredClone(body), true, structuredClone(CREDS), "kiro")));
    const extra = p.additionalModelRequestFields || {};
    const content = String(p.conversationState?.currentMessage?.userInputMessage?.content || "");
    // Kiro cannot switch thinking off (its schema knows only "adaptive"; with no field at all
    // Opus 5.5 thinks by itself): "off" is the lowest effort with the thinking display omitted,
    // and no <thinking_mode> line, the same as thinking disabled alone.
    const shape = `${extra.thinking?.display ?? "none"}/${extra.output_config?.effort ?? "none"}/${content.startsWith("<thinking_mode>") ? "line" : "no line"}`;
    check(`${direct === "1" ? "direct" : "old"} path: ${name}: Kiro is not asked to think`, shape === "omitted/low/no line", shape);
  }
}
// The other kinds: what Kiro gets (effort field, and the line in front of the message).
const asked = (body: Record<string, unknown>) => {
  const p = JSON.parse(JSON.stringify(translateRequest("claude", "kiro", "claude-sonnet-5", structuredClone(body), true, structuredClone(CREDS), "kiro")));
  const extra = p.additionalModelRequestFields || {};
  const content = String(p.conversationState?.currentMessage?.userInputMessage?.content || "");
  return `${extra.thinking?.display ?? "none"}/${extra.output_config?.effort ?? "none"}/${content.startsWith("<thinking_mode>") ? "line" : "no line"}`;
};
const base = { model: "claude-sonnet-5", max_tokens: 64000, messages: [{ role: "user", content: "hello" }] };
for (const direct of ["1", "0"]) {
  process.env.TROUTEAI_KIRO_CLAUDE_DIRECT = direct;
  const where = direct === "1" ? "direct" : "old";
  const off = asked({ ...base, thinking: { type: "disabled" } });
  check(`${where} path: thinking disabled alone: low effort, thinking omitted, no line`, off === "omitted/low/no line", off);
  const effortOnly = asked({ ...base, output_config: { effort: "medium" } });
  check(`${where} path: no thinking field, effort medium: thinking at medium`, effortOnly === "summarized/medium/line", effortOnly);
  const budget = asked({ ...base, thinking: { type: "enabled", budget_tokens: 2000 }, output_config: { effort: "max" } });
  check(`${where} path: enabled with a budget and an effort: the effort wins`, budget === "summarized/max/line", budget);
}
{
  process.env.TROUTEAI_KIRO_CLAUDE_DIRECT = "1";
  const adaptive = asked({ ...base, thinking: { type: "adaptive" } });
  check("direct path: adaptive with no effort asks for high", adaptive === "summarized/high/line", adaptive);
}
delete process.env.TROUTEAI_KIRO_CLAUDE_DIRECT;
process.exit(failed ? 1 : 0);
