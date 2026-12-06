// Prompt compression, risk gate: a Claude-format tool result keeps its text inside a
// `tool_result` block (a string or text parts). The spans the gate names there (an error line,
// a stack frame, a key) reach the model unchanged, as they do in an OpenAI tool message.
// Run from the repository root:
//   DATA_DIR=$(mktemp -d) npx tsx --tsconfig tsconfig.json tests/checks/check-w2-riskgate-tool-result.mts
const { applyCompression, applyCompressionAsync } =
  await import("../../open-sse/services/compression/strategySelector.ts");

let failed = 0;
const check = (name: string, ok: boolean, detail = "") => {
  if (!ok) failed++;
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`);
};

type Stats = { fallbackApplied?: boolean; riskGate?: { spansProtected?: number } };
type Block = { type?: string; tool_use_id?: string; content?: unknown };
const errorLine = "TypeError: Cannot read properties of undefined (reading 'total')";
const frame = "    at addTotals (src/shop/cart.js:41:7)";
const lines: string[] = [];
for (let i = 0; i < 400; i++) {
  if (i === 200) lines.push(errorLine, frame, "    at main (src/shop/index.js:9:3)");
  lines.push(`step ${i}: building part ${i} of the example shop`);
}
const testRun = lines.join("\n");
const claudeBody = (content: unknown) => ({
  messages: [
    { role: "user", content: "Run the tests." },
    {
      role: "assistant",
      content: [{ type: "tool_use", id: "toolu_1", name: "bash", input: { command: "npm test" } }],
    },
    { role: "user", content: [{ type: "tool_result", tool_use_id: "toolu_1", content }] },
  ],
});
const config = (gate: boolean) =>
  ({ enabled: true, ...(gate ? { riskGate: { enabled: true } } : {}) }) as never;
const resultBlock = (r: { body: Record<string, unknown> }) =>
  ((r.body.messages as Array<{ content: Block[] }>)[2].content[0] ?? {}) as Block;
const resultText = (r: { body: Record<string, unknown> }) => {
  const content = resultBlock(r).content;
  if (typeof content === "string") return content;
  return (content as Array<{ text?: string }>).map((p) => p.text ?? "").join("\n");
};

{
  const off = applyCompression(claudeBody(testRun), "rtk", { config: config(false) });
  check("gate off: RTK shortens a Claude tool result", resultText(off).length < testRun.length);
}

{
  const on = applyCompression(claudeBody(testRun), "rtk", { config: config(true) });
  const stats = on.stats as Stats | null;
  check(
    "gate on: the error line in a Claude tool result reaches the model",
    resultText(on).includes(errorLine),
    JSON.stringify(stats?.riskGate ?? null)
  );
  check("gate on: the stack frame in a Claude tool result reaches the model", resultText(on).includes(frame));
  check("gate on: no placeholder is left in the tool result", !resultText(on).includes("\u0000"));
  check(
    "gate on: the block keeps its type and tool_use_id",
    resultBlock(on).type === "tool_result" && resultBlock(on).tool_use_id === "toolu_1"
  );
}

{
  const parts = [{ type: "text", text: testRun }];
  const on = applyCompression(claudeBody(parts), "rtk", { config: config(true) });
  check("gate on: the error line in a text part of a tool result reaches the model", resultText(on).includes(errorLine));
}

{
  const on = await applyCompressionAsync(claudeBody(testRun), "stacked", {
    config: { ...(config(true) as object), stackedPipeline: [{ engine: "rtk" }] } as never,
  });
  check("gate on, async stacked RTK: the error line in a Claude tool result reaches the model", resultText(on).includes(errorLine));
}

{
  const short = "deploy done\npassword = example-value-for-the-check\nall good";
  const body = claudeBody(short);
  const on = applyCompression(body, "rtk", { config: config(true) });
  check("gate on: a short tool result with a secret comes back unchanged", resultText(on) === short);
  check(
    "gate on: the original body is not changed",
    JSON.stringify(body) === JSON.stringify(claudeBody(short))
  );
}

process.exit(failed ? 1 : 0);
