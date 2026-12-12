// Prompt compression, risk gate: a span the gate shields reaches the model unchanged. When an
// engine drops a shielded span (RTK cuts the lines of a long test run, lite cuts a long tool
// result), the request keeps its uncompressed body instead of losing that span. With the gate
// off, or when every shielded span survives, compression works as before.
// Run from the repository root:
//   DATA_DIR=$(mktemp -d) npx tsx --tsconfig tsconfig.json tests/checks/check-w2-riskgate-rtk.mts
const { applyCompression, applyCompressionAsync } =
  await import("../../open-sse/services/compression/strategySelector.ts");

let failed = 0;
const check = (name: string, ok: boolean, detail = "") => {
  if (!ok) failed++;
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`);
};

type Stats = { fallbackApplied?: boolean; validationWarnings?: string[]; riskGate?: unknown };
const errorLine = "TypeError: Cannot read properties of undefined (reading 'total')";
const frame = "    at addTotals (src/shop/cart.js:41:7)";
const lines: string[] = [];
for (let i = 0; i < 400; i++) {
  if (i === 200) lines.push(errorLine, frame, "    at main (src/shop/index.js:9:3)");
  lines.push(`step ${i}: building part ${i} of the example shop`);
}
const testRun = lines.join("\n");
const toolBody = (output: string) => ({
  messages: [
    { role: "user", content: "Run the tests." },
    {
      role: "assistant",
      content: "",
      tool_calls: [
        {
          id: "call_1",
          type: "function",
          function: { name: "bash", arguments: JSON.stringify({ command: "npm test" }) },
        },
      ],
    },
    { role: "tool", tool_call_id: "call_1", content: output },
  ],
});
const config = (gate: boolean) =>
  ({ enabled: true, ...(gate ? { riskGate: { enabled: true } } : {}) }) as never;
const toolText = (r: { body: Record<string, unknown> }) =>
  String((r.body.messages as Array<{ content: unknown }>)[2].content);

{
  const off = applyCompression(toolBody(testRun), "rtk", { config: config(false) });
  check("gate off: RTK shortens the test run", toolText(off).length < testRun.length);
  check("gate off: RTK keeps the stack frames", toolText(off).includes(frame));
}

{
  const on = applyCompression(toolBody(testRun), "rtk", { config: config(true) });
  const stats = on.stats as Stats | null;
  check(
    "gate on, RTK: the shielded error line reaches the model",
    toolText(on).includes(errorLine),
    JSON.stringify(stats?.riskGate ?? null)
  );
  check("gate on, RTK: the shielded stack frame reaches the model", toolText(on).includes(frame));
  check("gate on, RTK: no placeholder is left in the text", !toolText(on).includes("\u0000"));
  check(
    "gate on, RTK: the stats say the uncompressed body was kept",
    on.compressed === false && stats?.fallbackApplied === true,
    JSON.stringify(stats?.validationWarnings ?? null)
  );
}

{
  const on = await applyCompressionAsync(toolBody(testRun), "stacked", {
    config: { ...(config(true) as object), stackedPipeline: [{ engine: "rtk" }] } as never,
  });
  check("gate on, async stacked RTK: the error line reaches the model", toolText(on).includes(errorLine));
}

const pemKey = [
  "-----BEGIN " + "PRIVATE KEY-----",
  "made up example key body for the check only",
  "-----END " + "PRIVATE KEY-----",
].join("\n");
const words = (n: number) => Array.from({ length: n }, (_, i) => `word${i % 7}`).join(" ");

// Lite keeps the tool results of the current turn whole and cuts older ones: the result is
// followed by a later turn here.
const pastToolBody = (output: string) => {
  const body = toolBody(output) as { messages: unknown[] };
  return {
    ...body,
    messages: [
      ...body.messages,
      { role: "assistant", content: "The tests ran." },
      { role: "user", content: "Go on." },
    ],
  };
};

{
  const late = `${words(500)}\n${pemKey}\nend`;
  const r = applyCompression(pastToolBody(late), "lite", { config: config(true) });
  check(
    "gate on, lite: a key past the tool-result cut reaches the model",
    toolText(r).includes(pemKey),
    JSON.stringify(toolText(r).slice(-80))
  );
}

{
  const early = `${pemKey}\n${words(500)}`;
  const r = applyCompression(pastToolBody(early), "lite", { config: config(true) });
  check("gate on, lite: a key inside the kept part is kept", toolText(r).includes(pemKey));
  check("gate on, lite: the long result is still cut", r.compressed === true && toolText(r).length < early.length);
}

process.exit(failed ? 1 : 0);
