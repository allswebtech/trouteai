// Claude-wire tool `type` normalization at dispatch: strict gateways (MiniMax) require an
// explicit `type: "custom"`, while the inverse gateways (DeepSeek's Anthropic endpoint,
// agentrouter) reject it and need the field omitted. Built-in tool types and non-object
// entries are left untouched. Fake data only; no network.
//   sh tests/checks/run.sh check-stream-claude-tool-type.mts
for (const level of ["log", "info", "debug", "warn", "error"] as const) console[level] = () => {};
const { defaultClaudeToolType, stripClaudeCustomToolType, normalizeClaudeToolsForDispatch } =
  await import("../../open-sse/handlers/chatCore/claudeToolDefaults.ts");

let failed = 0;
const check = (name: string, ok: boolean, detail = "") => {
  if (!ok) failed++;
  process.stdout.write(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}\n`);
};
const tools = () => [
  { name: "get_weather", input_schema: { type: "object" } },
  { type: "custom", name: "search", input_schema: { type: "object" } },
  { type: "bash_20241022", name: "bash" },
  null,
  "garbage",
];

// defaultClaudeToolType: missing type → "custom", others untouched.
{
  const out = defaultClaudeToolType(tools()) as any[];
  check("default: missing type → custom", out[0].type === "custom" && out[0].name === "get_weather");
  check("default: explicit custom kept", out[1].type === "custom");
  check("default: built-in type kept", out[2].type === "bash_20241022");
  check("default: null passed through", out[3] === null);
  check("default: primitive passed through", out[4] === "garbage");
}

// stripClaudeCustomToolType: drop only type === "custom".
{
  const out = stripClaudeCustomToolType(tools()) as any[];
  check("strip: missing type stays absent", !("type" in out[0]) && out[0].name === "get_weather");
  check("strip: explicit custom removed", !("type" in out[1]) && out[1].name === "search");
  check("strip: built-in type kept", out[2].type === "bash_20241022");
  check("strip: null passed through", out[3] === null);
  check("strip: original object not mutated", (tools()[1] as any).type === "custom");
}

// normalizeClaudeToolsForDispatch: provider picks the direction.
{
  const forDeepseek = normalizeClaudeToolsForDispatch(tools(), "deepseek") as any[];
  check("dispatch deepseek: strips custom", !("type" in forDeepseek[1]));
  const forAgentrouter = normalizeClaudeToolsForDispatch(tools(), "agentrouter") as any[];
  check("dispatch agentrouter: strips custom", !("type" in forAgentrouter[1]));
  const forMinimax = normalizeClaudeToolsForDispatch(tools(), "minimax") as any[];
  check("dispatch minimax: defaults missing → custom", forMinimax[0].type === "custom");
  const forNull = normalizeClaudeToolsForDispatch(tools(), null) as any[];
  check("dispatch unknown provider: defaults", forNull[0].type === "custom");
}

check("non-array input returned unchanged", normalizeClaudeToolsForDispatch(undefined, "deepseek") === undefined);

process.stdout.write(failed === 0 ? "PASS  all\n" : `FAIL  ${failed} case(s)\n`);
process.exit(failed === 0 ? 0 : 1);
