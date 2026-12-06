// The Responses -> Chat stream translator (open-sse/translator/response/openai-responses.ts): a
// Responses upstream ends an answer it cut at max_output_tokens with `response.incomplete`, not
// `response.completed`. A Chat client gets finish_reason "length" with the usage, and a Claude
// client stop_reason "max_tokens", so a coding agent knows the answer was cut. Answers that end
// with response.completed are as before. No network: the translators are called directly. Run
// from the repository root:
//   DATA_DIR=$(mktemp -d) npx tsx --tsconfig tsconfig.json tests/checks/check-w2-responses-incomplete.mts
for (const level of ["log", "info", "debug", "warn"] as const) console[level] = () => {};
const { translateResponse, initState, initTranslators } =
  await import("../../open-sse/translator/index.ts");
const { FORMATS } = await import("../../open-sse/translator/formats.ts");
await initTranslators();

let failed = 0;
const check = (name: string, ok: boolean, detail = "") => {
  if (!ok) failed++;
  process.stdout.write(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}\n`);
};

const USAGE = { input_tokens: 12, output_tokens: 64, total_tokens: 76 };
const created = { type: "response.created", response: { id: "resp_1", model: "fake-model" } };
const text = { type: "response.output_text.delta", item_id: "msg_1", delta: "The first part" };
const terminal = (type: string, extra: Record<string, unknown> = {}) => ({
  type,
  response: {
    id: "resp_1",
    status: type.slice("response.".length),
    output: [],
    usage: USAGE,
    ...extra,
  },
});
const toolAdded = {
  type: "response.output_item.added",
  item: { type: "function_call", call_id: "call_1", name: "read_file", arguments: "" },
};
const toolDone = {
  type: "response.output_item.done",
  item: { type: "function_call", call_id: "call_1", name: "read_file", arguments: '{"path":"a"}' },
};

function run(client: string, events: unknown[]) {
  const state: any = initState(client);
  const out: any[] = [];
  for (const e of events)
    out.push(...translateResponse(FORMATS.OPENAI_RESPONSES, client, e, state));
  out.push(...translateResponse(FORMATS.OPENAI_RESPONSES, client, null, state));
  return out;
}
const chatFinal = (out: any[]) => out.filter((c) => c?.choices?.[0]?.finish_reason);

// ---- cut at max_output_tokens ----
{
  const out = run(FORMATS.OPENAI, [
    created,
    text,
    terminal("response.incomplete", { incomplete_details: { reason: "max_output_tokens" } }),
  ]);
  const finals = chatFinal(out);
  check(
    "Chat client, answer cut at max_output_tokens: one final chunk with finish_reason length",
    finals.length === 1 && finals[0].choices[0].finish_reason === "length",
    JSON.stringify(finals.map((c) => c.choices[0].finish_reason))
  );
  check(
    "Chat client, answer cut at max_output_tokens: the usage comes with it",
    finals[0]?.usage?.prompt_tokens === 12 && finals[0]?.usage?.completion_tokens === 64,
    JSON.stringify(finals[0]?.usage)
  );
}
{
  const out = run(FORMATS.CLAUDE, [
    created,
    text,
    terminal("response.incomplete", { incomplete_details: { reason: "max_output_tokens" } }),
  ]);
  const md = out.filter((e) => e?.type === "message_delta");
  check(
    "Claude client, answer cut at max_output_tokens: stop_reason max_tokens",
    md.length === 1 && md[0].delta?.stop_reason === "max_tokens",
    JSON.stringify(md.map((e) => e.delta))
  );
  check(
    "Claude client, answer cut at max_output_tokens: output_tokens 64",
    md[0]?.usage?.output_tokens === 64,
    JSON.stringify(md[0]?.usage)
  );
  check(
    "Claude client: one message_stop",
    out.filter((e) => e?.type === "message_stop").length === 1
  );
}
{
  const out = run(FORMATS.OPENAI, [
    created,
    text,
    terminal("response.incomplete", { incomplete_details: { reason: "content_filter" } }),
  ]);
  const finals = chatFinal(out);
  check(
    "Chat client, answer stopped by the content filter: finish_reason content_filter",
    finals.length === 1 && finals[0].choices[0].finish_reason === "content_filter",
    JSON.stringify(finals.map((c) => c.choices[0].finish_reason))
  );
}
{
  const out = run(FORMATS.OPENAI, [
    created,
    toolAdded,
    terminal("response.incomplete", { incomplete_details: { reason: "max_output_tokens" } }),
  ]);
  const finals = chatFinal(out);
  check(
    "Chat client, cut inside a tool call: finish_reason length (the call is not whole)",
    finals.length === 1 && finals[0].choices[0].finish_reason === "length",
    JSON.stringify(finals.map((c) => c.choices[0].finish_reason))
  );
}

// ---- unchanged: response.completed ----
{
  const out = run(FORMATS.OPENAI, [created, text, terminal("response.completed")]);
  const finals = chatFinal(out);
  check(
    "unchanged: response.completed gives stop with the usage",
    finals.length === 1 &&
      finals[0].choices[0].finish_reason === "stop" &&
      finals[0].usage?.prompt_tokens === 12,
    JSON.stringify(finals)
  );
}
{
  const out = run(FORMATS.OPENAI, [created, toolAdded, toolDone, terminal("response.completed")]);
  const finals = chatFinal(out);
  check(
    "unchanged: a tool call and response.completed give tool_calls",
    finals.length === 1 && finals[0].choices[0].finish_reason === "tool_calls",
    JSON.stringify(finals.map((c) => c.choices[0].finish_reason))
  );
}
{
  const out = run(FORMATS.CLAUDE, [created, text, terminal("response.completed")]);
  const md = out.filter((e) => e?.type === "message_delta");
  check(
    "unchanged: response.completed to a Claude client gives end_turn",
    md.length === 1 && md[0].delta?.stop_reason === "end_turn",
    JSON.stringify(md.map((e) => e.delta))
  );
}
{
  const out = run(FORMATS.OPENAI, [created, text]);
  const finals = chatFinal(out);
  check(
    "unchanged: a stream that ends without a terminal event gives stop at the flush",
    finals.length === 1 && finals[0].choices[0].finish_reason === "stop",
    JSON.stringify(finals.map((c) => c.choices[0].finish_reason))
  );
}

process.stdout.write(failed ? `${failed} failed\n` : "all passed\n");
process.exit(failed ? 1 : 0);
