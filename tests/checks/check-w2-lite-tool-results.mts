// Prompt compression, lite mode: two tool results with the same text are both kept (each
// answers its own call), and so are two assistant turns that differ only in their tool calls.
// Repeated plain messages are still dropped as before.
// Run from the repository root:
//   DATA_DIR=$(mktemp -d) npx tsx --tsconfig tsconfig.json tests/checks/check-w2-lite-tool-results.mts
const { applyLiteCompression } = await import("../../open-sse/services/compression/lite.ts");
const { applyCompression } =
  await import("../../open-sse/services/compression/strategySelector.ts");
const { fixMissingToolResponses } =
  await import("../../open-sse/translator/helpers/toolCallHelper.ts");

let failed = 0;
const check = (name: string, ok: boolean, detail = "") => {
  if (!ok) failed++;
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`);
};

type Msg = { role: string; content: unknown; tool_call_id?: string; tool_calls?: unknown[] };
const toolBody = () => ({
  model: "example-model",
  messages: [
    { role: "user", content: "Touch both files." },
    {
      role: "assistant",
      content: "",
      tool_calls: [
        { id: "call_a", type: "function", function: { name: "touch", arguments: '{"f":"a"}' } },
        { id: "call_b", type: "function", function: { name: "touch", arguments: '{"f":"b"}' } },
      ],
    },
    { role: "tool", tool_call_id: "call_a", content: "OK" },
    { role: "tool", tool_call_id: "call_b", content: "OK" },
    { role: "user", content: "Thanks.\n\n\n\nGo on." },
  ] as Msg[],
});
const answered = (messages: Msg[]) =>
  messages.filter((m) => m.role === "tool").map((m) => m.tool_call_id);

{
  const r = applyLiteCompression(toolBody(), {});
  const ids = answered(r.body.messages as Msg[]);
  check(
    "lite keeps both tool results with the same text",
    ids.length === 2 && ids.includes("call_a") && ids.includes("call_b"),
    JSON.stringify(ids)
  );
  const repaired = fixMissingToolResponses({ messages: r.body.messages as Msg[] });
  const after = answered(repaired.messages as Msg[]);
  check(
    "after the translator's repair every call still has its own result",
    after.includes("call_a") && after.includes("call_b"),
    JSON.stringify(after)
  );
  check("lite still collapses the blank lines", r.compressed === true);
}

{
  const r = applyCompression(toolBody(), "lite", { config: { enabled: true } as never });
  const ids = answered(r.body.messages as Msg[]);
  check("lite mode through applyCompression keeps both results", ids.length === 2, JSON.stringify(ids));
}

{
  const call = (id: string) => ({
    id,
    type: "function",
    function: { name: "look", arguments: "{}" },
  });
  const body = {
    messages: [
      { role: "user", content: "Look twice." },
      { role: "assistant", content: "", tool_calls: [call("call_x")] },
      { role: "assistant", content: "", tool_calls: [call("call_y")] },
      { role: "tool", tool_call_id: "call_x", content: "one" },
      { role: "tool", tool_call_id: "call_y", content: "two" },
    ] as Msg[],
  };
  const r = applyLiteCompression(body, {});
  const calls = (r.body.messages as Msg[]).flatMap((m) =>
    Array.isArray(m.tool_calls) ? m.tool_calls.map((c) => (c as { id: string }).id) : []
  );
  check(
    "two assistant turns with empty text and their own tool calls are both kept",
    calls.length === 2,
    JSON.stringify(calls)
  );
}

{
  const body = {
    messages: [
      { role: "user", content: "same words" },
      { role: "user", content: "same words" },
      { role: "assistant", content: "fine" },
    ] as Msg[],
  };
  const r = applyLiteCompression(body, {});
  check(
    "a repeated plain user message is still dropped",
    (r.body.messages as Msg[]).length === 2 && r.compressed === true
  );
}

process.exit(failed ? 1 : 0);
