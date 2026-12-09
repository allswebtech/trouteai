// Responses-API streams and textual reasoning:
//   - Chat -> Responses: a chunk that carries reasoning text inside an open <think> block and a
//     tool call (and the finish) in the same delta still gives the tool call and the end of the
//     response;
//   - Responses -> Chat: a reasoning summary that was streamed as deltas is not sent again from
//     the item's done snapshot when the upstream rotated the item id (matched by output_index);
//     an item that had no deltas still gets its summary.
// No network: the stream translators are called directly with made-up chunks.
// Run from the repository root:
//   DATA_DIR=$(mktemp -d) npx tsx --tsconfig tsconfig.json tests/checks/check-claude-translate-responses-reasoning.mts
for (const level of ["log", "info", "debug", "warn"] as const) console[level] = () => {};
const { openaiToOpenAIResponsesResponse, openaiResponsesToOpenAIResponse } =
  await import("../../open-sse/translator/response/openai-responses.ts");
const { initState } = await import("../../open-sse/translator/index.ts");
const { FORMATS } = await import("../../open-sse/translator/formats.ts");

let failed = 0;
const check = (name: string, ok: boolean, detail = "") => {
  if (!ok) failed++;
  process.stdout.write(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}\n`);
};

const chunk = (delta: Record<string, unknown>, finish: string | null = null) => ({
  id: "chatcmpl-1",
  object: "chat.completion.chunk",
  created: 1,
  model: "deepseek-r1",
  choices: [{ index: 0, delta, finish_reason: finish }],
});

function toResponses(chunks: unknown[]) {
  const state: any = initState(FORMATS.OPENAI_RESPONSES);
  state.parseTextualReasoningTags = true;
  const events: any[] = [];
  for (const c of chunks) {
    const out = openaiToOpenAIResponsesResponse(c, state);
    if (Array.isArray(out)) events.push(...out);
  }
  const tail = openaiToOpenAIResponsesResponse(null, state);
  if (Array.isArray(tail)) events.push(...tail);
  return events.map((e) => (typeof e === "object" && e?.event ? { type: e.event, ...e.data } : e));
}
const types = (events: any[]) => events.map((e) => e?.type ?? e?.event).filter(Boolean);
const toolCall = {
  tool_calls: [
    { index: 0, id: "call_1", type: "function", function: { name: "read", arguments: '{"p":1}' } },
  ],
};

{
  const events = toResponses([
    chunk({ role: "assistant", content: "<think>plan the" }),
    chunk({ content: " read", ...toolCall }, "tool_calls"),
  ]);
  const t = types(events);
  const fnAdded = events.some(
    (e) => e?.type === "response.output_item.added" && e.item?.type === "function_call"
  );
  check(
    "reasoning and a tool call in one chunk: the tool call is kept",
    fnAdded,
    t.join(",").slice(0, 300)
  );
  check(
    "reasoning and a tool call in one chunk: the response completes",
    t.includes("response.completed"),
    t.slice(-4).join(",")
  );
  const reasoning = events
    .filter(
      (e) =>
        e?.type === "response.reasoning_summary_text.delta" ||
        e?.type === "response.reasoning_text.delta"
    )
    .map((e) => e.delta)
    .join("");
  check("the reasoning text is still streamed", reasoning.includes("plan the read"), reasoning);
}
{
  const events = toResponses([
    chunk({ role: "assistant", content: "<think>plan" }),
    chunk({ content: " more" }),
    chunk({ content: "</think>Answer." }),
    chunk({}, "stop"),
  ]);
  const text = events
    .filter((e) => e?.type === "response.output_text.delta")
    .map((e) => e.delta)
    .join("");
  check("a normal think block then text still works", text === "Answer.", JSON.stringify(text));
}

function toChat(events: Array<Record<string, unknown>>) {
  const state: any = initState(FORMATS.OPENAI);
  const out: any[] = [];
  for (const e of events) {
    const r = openaiResponsesToOpenAIResponse(e, state);
    if (Array.isArray(r)) out.push(...r);
    else if (r) out.push(r);
  }
  return out
    .map((c) => c?.choices?.[0]?.delta?.reasoning_content)
    .filter((x) => typeof x === "string")
    .join("");
}
const created = { type: "response.created", response: { id: "resp_1", model: "gpt-x" } };
{
  const reasoning = toChat([
    created,
    {
      type: "response.reasoning_summary_text.delta",
      item_id: "rs_a",
      output_index: 0,
      delta: "Thinking hard.",
    },
    {
      type: "response.output_item.done",
      output_index: 0,
      item: {
        type: "reasoning",
        id: "rs_b",
        summary: [{ type: "summary_text", text: "Thinking hard." }],
      },
    },
  ]);
  check(
    "a rotated item id does not repeat the streamed summary",
    reasoning === "Thinking hard.",
    JSON.stringify(reasoning)
  );
}
{
  const reasoning = toChat([
    created,
    {
      type: "response.reasoning_summary_text.delta",
      item_id: "rs_a",
      output_index: 0,
      delta: "First.",
    },
    {
      type: "response.output_item.done",
      output_index: 2,
      item: { type: "reasoning", id: "rs_c", summary: [{ type: "summary_text", text: "Second." }] },
    },
  ]);
  check(
    "another reasoning item without deltas still gets its summary",
    reasoning.includes("First.") && reasoning.includes("Second."),
    JSON.stringify(reasoning)
  );
}
{
  const reasoning = toChat([
    created,
    {
      type: "response.reasoning_summary_text.delta",
      item_id: "rs_a",
      output_index: 0,
      delta: "Same id.",
    },
    {
      type: "response.output_item.done",
      output_index: 0,
      item: {
        type: "reasoning",
        id: "rs_a",
        summary: [{ type: "summary_text", text: "Same id." }],
      },
    },
  ]);
  check(
    "the same item id is still not repeated",
    reasoning === "Same id.",
    JSON.stringify(reasoning)
  );
}

process.stdout.write(failed ? `\n${failed} FAILED\n` : "\nall passed\n");
process.exit(failed ? 1 : 0);
