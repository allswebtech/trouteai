// Responses passthrough (an OpenAI Responses client, a Responses upstream): a tool call the model
// wrote as text becomes a function call. The client gets every event once, with its `event:`
// name and its data together (no `event:` line left alone), and the client log counts exactly
// the events the client got, `response.completed` once. Plain answers, an answer cut into
// one-byte pieces and a text that only looks like a call are covered too. Offline.
// Run from the repository root:
//   DATA_DIR=$(mktemp -d) npx tsx --tsconfig tsconfig.json tests/checks/check-stream-responses-text-call.mts
const { createPassthroughStreamWithLogger } = await import("../../open-sse/utils/stream.ts");

let pass = 0;
let fail = 0;
function check(name: string, ok: boolean, detail = "") {
  if (ok) pass++;
  else fail++;
  console.log(`${ok ? "PASS" : "FAIL"} ${name}${detail ? ` (${detail})` : ""}`);
}

type Ev = Record<string, unknown> & { type: string };
const tools = [{ type: "function", name: "get_weather", parameters: { type: "object" } }];

async function run(events: Ev[], opts: { pieces?: number; withTools?: boolean } = {}) {
  const text = events.map((e) => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`).join("");
  const bytes = new TextEncoder().encode(text);
  const size = opts.pieces ?? bytes.length;
  const source = new ReadableStream<Uint8Array>({
    start(c) {
      for (let i = 0; i < bytes.length; i += size) c.enqueue(bytes.slice(i, i + size));
      c.close();
    },
  });
  const body = {
    model: "alpha-model",
    stream: true,
    ...(opts.withTools === false ? {} : { tools }),
    input: "Weather in Paris?",
  };
  let completed: Record<string, any> | null = null;
  const out = await new Response(
    source.pipeThrough(
      createPassthroughStreamWithLogger(
        "alpha",
        null,
        null,
        "alpha-model",
        null,
        body,
        (p: unknown) => {
          completed = p as Record<string, any>;
        },
        null,
        null,
        "openai-responses"
      ) as never
    )
  ).text();
  const blocks = out.split("\n\n").filter((b) => b.trim());
  const data = blocks
    .flatMap((b) => b.split("\n"))
    .filter((l) => l.startsWith("data: {"))
    .map((l) => JSON.parse(l.slice(6)) as Ev);
  const lonelyEvents = blocks.filter(
    (b) => b.split("\n").some((l) => l.startsWith("event:")) && !b.includes("\ndata:")
  );
  const mismatched = blocks.filter((b) => {
    const ev = /^event: (.+)$/m.exec(b)?.[1];
    const d = /^data: (\{.*\})$/m.exec(b)?.[1];
    return ev && d && (JSON.parse(d) as Ev).type !== ev;
  });
  return { out, data, lonelyEvents, mismatched, completed: completed as Record<string, any> | null };
}

const created: Ev = { type: "response.created", response: { id: "resp_a", status: "in_progress", output: [] } };
const done: Ev = { type: "response.completed", response: { id: "resp_a", status: "completed", output: [] } };
const delta = (d: string): Ev => ({ type: "response.output_text.delta", item_id: "msg_1", output_index: 0, delta: d });
const CALL = '[Tool call: get_weather]\nArguments: {"city":"Paris"}';

for (const [label, events, pieces] of [
  ["one textual call", [created, delta(CALL), done], undefined],
  ["one textual call, one-byte pieces", [created, delta(CALL), done], 1],
  ["a textual call over two deltas", [created, delta(CALL.slice(0, 20)), delta(CALL.slice(20)), done], undefined],
] as Array<[string, Ev[], number | undefined]>) {
  const r = await run(events, { pieces });
  const calls = r.data.filter((e) => e.type === "response.function_call_arguments.done");
  check(`${label}: the client gets one function call`, calls.length === 1, r.data.map((e) => e.type).join(","));
  check(`${label}: no event line without its data`, r.lonelyEvents.length === 0, JSON.stringify(r.lonelyEvents));
  check(`${label}: every event name matches its data`, r.mismatched.length === 0, JSON.stringify(r.mismatched));
  check(
    `${label}: the log counts the events the client got`,
    r.completed?.clientPayload?._eventCount === r.data.length,
    `logged ${r.completed?.clientPayload?._eventCount} sent ${r.data.length}`
  );
  check(
    `${label}: the call is in the log summary`,
    (r.completed?.clientPayload?.summary?.output || []).some((o: Record<string, unknown>) => o.type === "function_call" && o.name === "get_weather")
  );
  check(`${label}: the summary keeps the upstream response id`, r.completed?.clientPayload?.summary?.id === "resp_a");
}

// A plain answer: every upstream event reaches the client and the log once.
{
  const r = await run([created, delta("Sunny, "), delta("22 C."), done]);
  check("plain answer: every event reaches the client", r.data.length === 4, r.data.map((e) => e.type).join(","));
  check("plain answer: response.completed once on the wire", r.data.filter((e) => e.type === "response.completed").length === 1);
  check(
    "plain answer: the log counts each event once",
    r.completed?.clientPayload?._eventCount === 4,
    `logged ${r.completed?.clientPayload?._eventCount}`
  );
  check("plain answer: no event line without its data", r.lonelyEvents.length === 0);
}

// Text that only looks like a call (the tool is not declared) stays text.
{
  const r = await run([created, delta('[Tool call: other_tool]\nArguments: {"x":1}'), done]);
  check(
    "undeclared tool: no function call made up",
    !r.data.some((e) => e.type === "response.function_call_arguments.done"),
    r.data.map((e) => e.type).join(",")
  );
  check(
    "undeclared tool: the log counts the events the client got",
    r.completed?.clientPayload?._eventCount === r.data.length,
    `logged ${r.completed?.clientPayload?._eventCount} sent ${r.data.length}`
  );
}

// No tools in the request: the text goes on as text.
{
  const r = await run([created, delta(CALL), done], { withTools: false });
  check("no tools: the text stays text", r.data.some((e) => e.type === "response.output_text.delta" && e.delta === CALL));
  check("no tools: no event line without its data", r.lonelyEvents.length === 0);
}

// An empty stream: no crash, nothing invented.
{
  const r = await run([]);
  check("empty upstream: no function call invented", !r.data.some((e) => e.type === "response.function_call_arguments.done"));
}

console.log(`\n${pass} passed, ${fail} failed`);
if (fail) process.exit(1);
