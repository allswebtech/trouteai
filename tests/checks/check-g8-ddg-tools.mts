// DuckDuckGo AI Chat with tools: the model is told to write a tool call as a `<tool>` block, and
// a streamed answer gives it to the client as a tool call (as the answer that is not streamed
// does), never as `<tool>` text. A streamed answer with tools and no call gives the whole text and
// finish "stop". Fake data only; no network. Run from the repository root:
//   sh tests/checks/run.sh check-g8-ddg-tools.mts
for (const level of ["log", "info", "debug", "warn", "error"] as const) console[level] = () => {};
const { DuckDuckGoWebExecutor } = await import("../../open-sse/executors/duckduckgo-web.ts");

let failed = 0;
const check = (name: string, ok: boolean, detail = "") => {
  if (!ok) failed++;
  process.stdout.write(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}\n`);
};
type Json = any;

const encoder = new TextEncoder();
const ddgBytes = (pieces: string[]) =>
  encoder.encode(
    pieces
      .map(
        (message) => `data: ${JSON.stringify({ role: "assistant", message, action: "success" })}\n`
      )
      .join("") + "data: [DONE]\n"
  );
const upstream = (bytes: Uint8Array) =>
  new Response(bytes, { headers: { "Content-Type": "text/event-stream" } });

const TOOLS = [
  {
    type: "function",
    function: {
      name: "get_weather",
      description: "Weather for a city",
      parameters: { type: "object", properties: { city: { type: "string" } } },
    },
  },
];
const executor = new DuckDuckGoWebExecutor() as unknown as {
  processResponse(
    response: Response,
    streaming: boolean,
    hasTools?: boolean,
    requestedTools?: unknown
  ): Promise<Response>;
};

async function streamed(pieces: string[], tools: unknown) {
  const res = await executor.processResponse(upstream(ddgBytes(pieces)), true, !!tools, tools);
  const out = await res.text();
  let content = "";
  let finish: string | null = null;
  const calls: Json[] = [];
  let done = false;
  for (const line of out.split("\n")) {
    if (line === "data: [DONE]") done = true;
    if (!line.startsWith("data: {")) continue;
    const choice = JSON.parse(line.slice(6)).choices?.[0];
    if (typeof choice?.delta?.content === "string") content += choice.delta.content;
    if (Array.isArray(choice?.delta?.tool_calls)) calls.push(...choice.delta.tool_calls);
    if (choice?.finish_reason) finish = choice.finish_reason;
  }
  return { content, finish, calls, done };
}

// The block arrives in pieces, as the model writes it.
const CALL = [
  'Let me check. <tool>{"name": "get_wea',
  'ther", "arguments": {"city": "Par',
  'is"}}</tool>',
];

{
  const whole = await (
    await executor.processResponse(upstream(ddgBytes(CALL)), false, true, TOOLS)
  ).json();
  const call = whole.choices?.[0]?.message?.tool_calls?.[0];
  check(
    "not streamed (control): the <tool> block is a tool call",
    call?.function?.name === "get_weather" && whole.choices[0].finish_reason === "tool_calls",
    JSON.stringify(whole.choices?.[0]).slice(0, 160)
  );
}
{
  const r = await streamed(CALL, TOOLS);
  const call = r.calls[0];
  let args: Json = null;
  try {
    args = JSON.parse(call?.function?.arguments ?? "");
  } catch {
    args = null;
  }
  check(
    "streamed: the <tool> block is a tool call with its arguments",
    r.calls.length === 1 &&
      call?.function?.name === "get_weather" &&
      args?.city === "Paris" &&
      typeof call?.id === "string" &&
      call?.index === 0,
    JSON.stringify({ calls: r.calls, content: r.content }).slice(0, 200)
  );
  check(
    "streamed: no <tool> text reaches the client",
    !r.content.includes("<tool>"),
    JSON.stringify(r.content)
  );
  check(
    "streamed: finish_reason tool_calls, then [DONE]",
    r.finish === "tool_calls" && r.done,
    `${r.finish} ${r.done}`
  );
}
{
  const r = await streamed(["The weather ", "is fine."], TOOLS);
  check(
    "streamed with tools, no call: the whole text and finish stop",
    r.content === "The weather is fine." && r.calls.length === 0 && r.finish === "stop" && r.done,
    JSON.stringify(r)
  );
}
{
  // Without tools the answer streams as before, piece by piece.
  const res = await executor.processResponse(
    upstream(ddgBytes(["a", "b"])),
    true,
    false,
    undefined
  );
  const deltas = (await res.text())
    .split("\n")
    .filter((l) => l.startsWith("data: {"))
    .map((l) => JSON.parse(l.slice(6)).choices?.[0]?.delta?.content);
  check(
    "no tools: each piece streams as it comes",
    JSON.stringify(deltas) === '["a","b"]',
    JSON.stringify(deltas)
  );
}

{
  // Through the stream the client reads (chatCore's passthrough for an OpenAI client).
  const { createPassthroughStreamWithLogger } = await import("../../open-sse/utils/stream.ts");
  const res = await executor.processResponse(upstream(ddgBytes(CALL)), true, true, TOOLS);
  const body = { model: "gpt-5.4-mini", stream: true, tools: TOOLS, messages: [] };
  const out = await new Response(
    (res.body as ReadableStream<Uint8Array>).pipeThrough(
      createPassthroughStreamWithLogger(
        "duckduckgo-web",
        null,
        null,
        "gpt-5.4-mini",
        null,
        body,
        null,
        null,
        null,
        "openai"
      ) as never
    )
  ).text();
  const chunks = out
    .split("\n")
    .filter((l) => l.startsWith("data: {"))
    .map((l) => JSON.parse(l.slice(6)));
  const calls = chunks.flatMap((c) => c.choices?.[0]?.delta?.tool_calls ?? []);
  const finishes = chunks.map((c) => c.choices?.[0]?.finish_reason).filter(Boolean);
  const dones = out.split("\n").filter((l) => l === "data: [DONE]").length;
  check(
    "through the client stream: one tool call, one finish tool_calls, one [DONE]",
    calls.length === 1 &&
      calls[0]?.function?.name === "get_weather" &&
      JSON.stringify(finishes) === '["tool_calls"]' &&
      dones === 1 &&
      !out.includes("<tool>"),
    JSON.stringify({ calls: calls.length, finishes, dones }).slice(0, 200)
  );
}

if (failed) process.exitCode = 1;
