// A tool name longer than Kiro takes (64 characters) is shortened for Kiro (sanitizeKiroTools); a
// Claude client must get the name it sent back, also when the tool call comes in the middle of a
// streamed answer (after text and another tool call). Driven through the executor's answer and
// the client stream pipeline (createSSEStream with the request's name map), on the direct path
// and on the path through OpenAI chunks, and read with the Anthropic SDK's own stream reader.
// Fake data only; no network. Run from the repository root:
//   sh tests/checks/run.sh check-kiro-tool-names-back.mts
import Anthropic from "@anthropic-ai/sdk";

for (const level of ["log", "info", "debug", "warn", "error"] as const) console[level] = () => {};
const { KiroExecutor } = await import("../../open-sse/executors/kiro.ts");
const { crc32 } = await import("../../open-sse/executors/kiro/eventstream.ts");
const { initTranslators } = await import("../../open-sse/translator/index.ts");
const { createSSEStream } = await import("../../open-sse/utils/stream.ts");
const { kiroToolName } = await import("../../open-sse/utils/kiroSanitizer.ts");
await initTranslators();

let failed = 0;
const check = (name: string, ok: boolean, detail = "") => {
  if (!ok) failed++;
  process.stdout.write(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}\n`);
};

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
const tool = (id: string, name: string, input: string) => [
  frame("toolUseEvent", { name, toolUseId: id }),
  frame("toolUseEvent", { input, name, toolUseId: id }),
  frame("toolUseEvent", { name, stop: true, toolUseId: id }),
];

const LONG = `mcp__a_very_long_server_name_for_tests__${"read_the_whole_project_file_".repeat(2)}now`;
const SHORT = kiroToolName(LONG);
const MODEL = "claude-sonnet-5";
const frames = [
  frame("assistantResponseEvent", { content: "Two calls." }),
  ...tool("toolu_bdrk_01AAAAAAAAAAAAAAAAAAAAAAAA", "Read", '{"file_path":"/a"}'),
  ...tool("toolu_bdrk_01BBBBBBBBBBBBBBBBBBBBBBBB", SHORT, '{"path":"/b"}'),
  frame("metadataEvent", { stopReason: "TOOL_USE" }),
  frame("contextUsageEvent", { contextUsagePercentage: 1 }),
  frame("meteringEvent", { unit: "credit", usage: 0.1 }),
];

async function clientMessage(direct: boolean) {
  const upstream = new Response(
    new ReadableStream({
      start(c) {
        for (const f of frames) c.enqueue(f);
        c.close();
      },
    })
  );
  const sse = new KiroExecutor().transformEventStreamToSSE(upstream, MODEL, {
    ...(direct ? { answerFormat: "claude" } : {}),
  });
  const body = { model: MODEL, messages: [{ role: "user", content: "hi" }] };
  const text = await new Response(
    (sse.body as ReadableStream<Uint8Array>).pipeThrough(
      createSSEStream({
        targetFormat: "kiro",
        sourceFormat: "claude",
        provider: "kiro",
        model: MODEL,
        body,
        toolNameMap: new Map([[SHORT, LONG]]),
      }) as never
    )
  ).text();
  const client = new Anthropic({
    apiKey: "test",
    baseURL: "http://127.0.0.1:1",
    maxRetries: 0,
    fetch: (async () =>
      new Response(text, {
        status: 200,
        headers: { "content-type": "text/event-stream" },
      })) as never,
  });
  const message = (await client.messages
    .stream({ model: MODEL, max_tokens: 100, messages: [{ role: "user", content: "hi" }] })
    .finalMessage()) as any;
  return (message.content as any[])
    .filter((b) => b.type === "tool_use")
    .map((b) => `${b.name} ${JSON.stringify(b.input)}`);
}

check("the test name is longer than Kiro takes", LONG.length > 64 && SHORT !== LONG, SHORT);
for (const direct of [true, false]) {
  const tools = await clientMessage(direct);
  check(
    `${direct ? "direct path" : "path through OpenAI chunks"}: a shortened tool name in the middle of a streamed answer reaches the client as it sent it, its input whole`,
    tools.join(" | ") === `Read {"file_path":"/a"} | ${LONG} {"path":"/b"}`,
    tools.join(" | ")
  );
}

// Not streamed, as chatCore does it on the path through OpenAI chunks: the body parsed from the
// executor's answer, the names mapped back (kiroOpenAIBodyWithOriginalToolNames), then translated
// to the client's format (a Claude client with the direct path off; an OpenAI client as it is).
{
  const { parseNonStreamingSSEPayload } =
    await import("../../open-sse/handlers/chatCore/nonStreamingSse.ts");
  const { translateNonStreamingResponse } =
    await import("../../open-sse/handlers/responseTranslator.ts");
  const { kiroOpenAIBodyWithOriginalToolNames } =
    await import("../../open-sse/translator/response/kiro-to-openai.ts");
  const upstream = new Response(
    new ReadableStream({
      start(c) {
        for (const f of frames) c.enqueue(f);
        c.close();
      },
    })
  );
  const raw = await new KiroExecutor().transformEventStreamToSSE(upstream, MODEL).text();
  const parsed = parseNonStreamingSSEPayload(raw, "kiro", MODEL);
  const body = kiroOpenAIBodyWithOriginalToolNames(parsed?.body, new Map([[SHORT, LONG]])) as any;
  const openaiNames = (body?.choices?.[0]?.message?.tool_calls || []).map(
    (t: any) => t.function?.name
  );
  const claude = translateNonStreamingResponse(body, parsed?.format as string, "claude") as any;
  const claudeNames = (claude?.content || [])
    .filter((b: any) => b.type === "tool_use")
    .map((b: any) => b.name);
  check(
    "not streamed through OpenAI chunks: the shortened name comes back as sent, for an OpenAI client and for a Claude client with the direct path off",
    openaiNames.join(",") === `Read,${LONG}` && claudeNames.join(",") === `Read,${LONG}`,
    JSON.stringify({ openaiNames, claudeNames })
  );
}

if (failed) process.exitCode = 1;
