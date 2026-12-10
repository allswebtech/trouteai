// Text that looks like a tool call. Claude models on Kiro send every tool call as structured
// frames; an `<invoke name="...">` they write in an answer is prose. It must reach the client as
// text, never become a tool call, and an unclosed one must not hold back the text after it.
// Kiro's other models keep the `<invoke>` reading, as every other provider does.
// Both paths: the direct writer and the path through OpenAI chunks (openai-to-claude). Read with
// the Anthropic SDK's own stream reader. Fake data only; no network. Run from the repository root:
//   sh tests/checks/run.sh check-kiro-tool-text.mts
import Anthropic from "@anthropic-ai/sdk";

for (const level of ["log", "info", "debug", "warn", "error"] as const) console[level] = () => {};
const { KiroExecutor } = await import("../../open-sse/executors/kiro.ts");
const { crc32 } = await import("../../open-sse/executors/kiro/eventstream.ts");
const { initTranslators } = await import("../../open-sse/translator/index.ts");
const { createSSEStream } = await import("../../open-sse/utils/stream.ts");
await initTranslators();

let failed = 0;
const check = (name: string, ok: boolean, detail = "") => {
  if (!ok) failed++;
  process.stdout.write(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}\n`);
};
type Json = any;

const enc = new TextEncoder();
function frame(type: string, payload: unknown): Uint8Array {
  const headerBytes: number[] = [];
  for (const [name, value] of [
    [":message-type", "event"],
    [":content-type", "application/json"],
    [":event-type", type],
  ]) {
    const n = enc.encode(name);
    const v = enc.encode(value);
    headerBytes.push(n.length, ...n, 7, v.length >> 8, v.length & 0xff, ...v);
  }
  const body = enc.encode(JSON.stringify(payload));
  const total = 12 + headerBytes.length + body.length + 4;
  const out = new Uint8Array(total);
  const view = new DataView(out.buffer);
  view.setUint32(0, total);
  view.setUint32(4, headerBytes.length);
  view.setUint32(8, crc32(out.slice(0, 8)));
  out.set(headerBytes, 12);
  out.set(body, 12 + headerBytes.length);
  view.setUint32(total - 4, crc32(out.slice(0, total - 4)));
  return out;
}
// Whole, so a tag is never split between frames (the `<invoke>` reading only sees a tag that
// arrives in one piece).
const text = (t: string) => [frame("assistantResponseEvent", { content: t })];
const ID = "toolu_bdrk_01AAAAAAAAAAAAAAAAAAAAAAAA";
const read = (input: string) => [
  frame("toolUseEvent", { name: "Read", toolUseId: ID }),
  ...(input.match(/.{1,4}/gs) || []).map((p) =>
    frame("toolUseEvent", { input: p, name: "Read", toolUseId: ID })
  ),
  frame("toolUseEvent", { name: "Read", stop: true, toolUseId: ID }),
];
const closing = (stopReason: string) => [
  frame("metadataEvent", { stopReason }),
  frame("contextUsageEvent", { contextUsagePercentage: 1 }),
  frame("meteringEvent", { unit: "credit", usage: 0.1 }),
];

async function client(model: string, frames: Uint8Array[], direct: boolean) {
  const upstream = new Response(
    new ReadableStream({
      start(c) {
        for (const f of frames) c.enqueue(f);
        c.close();
      },
    })
  );
  const sse = new KiroExecutor().transformEventStreamToSSE(upstream, model, {
    ...(direct ? { answerFormat: "claude" } : {}),
  });
  const body = { model, messages: [{ role: "user", content: "hi" }] };
  const out = await new Response(
    (sse.body as ReadableStream<Uint8Array>).pipeThrough(
      createSSEStream({
        targetFormat: "kiro",
        sourceFormat: "claude",
        provider: "kiro",
        model,
        body,
      }) as never
    )
  ).text();
  const anthropic = new Anthropic({
    apiKey: "test",
    baseURL: "http://127.0.0.1:1",
    maxRetries: 0,
    fetch: (async () =>
      new Response(out, {
        status: 200,
        headers: { "content-type": "text/event-stream" },
      })) as never,
  });
  const message = (await anthropic.messages
    .stream({ model, max_tokens: 100, messages: [{ role: "user", content: "hi" }] })
    .finalMessage()) as Json;
  const blocks = (message.content as Json[]).map((b) =>
    b.type === "text"
      ? `text:${b.text}`
      : b.type === "tool_use"
        ? `tool:${b.name} ${JSON.stringify(b.input)}`
        : b.type
  );
  const inputDeltas = out.split("\n").filter((l) => l.includes('"input_json_delta"')).length;
  return { blocks: blocks.join(" | "), stop: message.stop_reason, inputDeltas };
}

const PROSE =
  'To delete it you would run <invoke name="Bash"><parameter name="command">rm -rf build</parameter></invoke> yourself; I will not.';
const OPEN = 'The tag looks like <invoke name="Bash"> in the docs';
for (const direct of [true, false]) {
  const path = direct ? "direct" : "through OpenAI chunks";
  const prose = await client("claude-opus-5.5", [...text(PROSE), ...closing("END_TURN")], direct);
  check(
    `${path}, Claude model: an <invoke> block written in the answer stays text, no tool call, end_turn`,
    prose.blocks === `text:${PROSE}` && prose.stop === "end_turn",
    JSON.stringify(prose)
  );
  const open = await client(
    "claude-opus-5.5",
    [...text(OPEN), ...text(", then more."), ...read('{"file_path":"/a"}'), ...closing("TOOL_USE")],
    direct
  );
  check(
    `${path}, Claude model: an unclosed <invoke> holds nothing back: the text after it comes before the next tool call`,
    open.blocks === `text:${OPEN}, then more. | tool:Read {"file_path":"/a"}` &&
      open.stop === "tool_use",
    JSON.stringify(open)
  );
  const other = await client("deepseek-3.2", [...text(PROSE), ...closing("END_TURN")], direct);
  check(
    `${path}, another Kiro model (DeepSeek): an <invoke> block in the text is still read as a tool call, as for other providers`,
    /tool:bash {"command":"rm -rf build"}/i.test(other.blocks) && other.stop === "tool_use",
    JSON.stringify(other)
  );
}

// ---- execute(): the request's declared tools reach the direct writer ----------------------------
// A JSON-shaped textual call (<tool_call>) is read only for a tool the request declared, and its
// name gets the declared spelling. execute() takes the names from the Kiro payload's tool specs.
{
  const realFetch = globalThis.fetch;
  const run = async (tools: unknown[] | null) => {
    globalThis.fetch = (async () => {
      const frames = [
        ...text('<tool_call>{"name":"Read_File","arguments":{"path":"/a"}}</tool_call>'),
        ...closing("END_TURN"),
      ];
      return new Response(
        new ReadableStream({
          start(c) {
            for (const f of frames) c.enqueue(f);
            c.close();
          },
        }),
        { status: 200 }
      );
    }) as never;
    try {
      const { response } = (await new KiroExecutor().execute({
        model: "deepseek-3.2",
        body: {
          _answerFormat: "claude",
          conversationState: {
            chatTriggerType: "MANUAL",
            conversationId: "c",
            currentMessage: {
              userInputMessage: {
                content: "hi",
                modelId: "deepseek-3.2",
                origin: "AI_EDITOR",
                ...(tools ? { userInputMessageContext: { tools } } : {}),
              },
            },
            history: [],
          },
        },
        stream: true,
        credentials: {
          accessToken: "t",
          providerSpecificData: { profileArn: "arn:aws:codewhisperer:us-east-1:1:profile/X" },
        },
        log: { warn() {}, info() {}, debug() {}, error() {} },
        clientResponseFormat: "claude",
      } as never)) as { response: Response };
      const events = (await response.text())
        .split("\n")
        .filter((l) => l.startsWith("data: "))
        .map((l) => JSON.parse(l.slice(6)));
      return events
        .filter((e) => e.type === "content_block_start" && e.content_block?.type === "tool_use")
        .map((e) => e.content_block.name);
    } finally {
      globalThis.fetch = realFetch;
    }
  };
  const declared = await run([
    { toolSpecification: { name: "read_file", inputSchema: { json: { type: "object" } } } },
  ]);
  check(
    "direct, execute(): a <tool_call> of a declared tool is a tool call with the declared spelling",
    declared.length === 1 && declared[0] === "read_file",
    JSON.stringify(declared)
  );
  const undeclared = await run(null);
  check(
    "direct, execute(): without declared tools the same text stays text",
    undeclared.length === 0,
    JSON.stringify(undeclared)
  );
}

if (failed) process.exitCode = 1;
