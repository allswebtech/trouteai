// Kiro's stop reasons as the client reads them. A reason that says the context window is full
// reaches a Claude client as model_context_window_exceeded (and an OpenAI client as length),
// after text and after thinking alone; any reason Kiro is not known to send is logged once per
// answer by structure only (its enum word and the frame counts); the known reasons keep their
// mapping. Fake data only; no network. Run from the repository root:
//   sh tests/checks/run.sh check-kiro-stop-reasons.mts
import Anthropic from "@anthropic-ai/sdk";

const warnings: string[] = [];
for (const level of ["log", "info", "debug", "error"] as const) console[level] = () => {};
console.warn = (...args: unknown[]) => void warnings.push(args.map(String).join(" "));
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
const text = (t: string) => frame("assistantResponseEvent", { content: t });
const thinking = (t: string) => frame("reasoningContentEvent", { text: t });
const tool = (id: string) => [
  frame("toolUseEvent", { name: "Read", toolUseId: id }),
  frame("toolUseEvent", { input: '{"file_path":"/a"}', name: "Read", toolUseId: id }),
  frame("toolUseEvent", { name: "Read", stop: true, toolUseId: id }),
];
const closing = (stopReason: string | null = "END_TURN", extra: Json = {}) => [
  ...(stopReason ? [frame("metadataEvent", { stopReason, ...extra })] : []),
  frame("contextUsageEvent", { contextUsagePercentage: 1 }),
  frame("meteringEvent", { unit: "credit", usage: 0.1 }),
];
const body = (frames: Uint8Array[]) =>
  new ReadableStream<Uint8Array>({
    start(c) {
      for (const f of frames) c.enqueue(f);
      c.close();
    },
  });
const MODEL = "claude-sonnet-5";
const REQUEST = {
  model: MODEL,
  max_tokens: 100,
  messages: [{ role: "user", content: "Tell me about the build." }],
};

type Opts = { claude?: boolean; limits?: Json };
const executorSse = (frames: Uint8Array[], opts: Opts = {}) =>
  new KiroExecutor().transformEventStreamToSSE(new Response(body(frames)), MODEL, {
    ...(opts.claude ? { answerFormat: "claude" } : {}),
    limits: opts.limits ?? null,
  });
const clientSse = async (frames: Uint8Array[], opts: Opts = {}) =>
  new Response(
    (executorSse(frames, opts).body as ReadableStream<Uint8Array>).pipeThrough(
      createSSEStream({
        targetFormat: "kiro",
        sourceFormat: "claude",
        provider: "kiro",
        model: MODEL,
        body: REQUEST,
      }) as never
    )
  ).text();
async function sdk(sse: string) {
  const client = new Anthropic({
    apiKey: "test",
    baseURL: "http://127.0.0.1:1",
    maxRetries: 0,
    fetch: (async () =>
      new Response(sse, {
        status: 200,
        headers: { "content-type": "text/event-stream" },
      })) as never,
  });
  const stream = client.messages.stream({
    model: MODEL,
    max_tokens: 100,
    messages: REQUEST.messages as never,
  });
  try {
    return { message: (await stream.finalMessage()) as Json, error: "" };
  } catch (e) {
    return { message: null, error: String((e as Error)?.message || e) };
  }
}
// The OpenAI chunks the executor writes for a request the Claude translator did not build.
const openaiFinish = async (frames: Uint8Array[]) => {
  const chunks = (await executorSse(frames).text())
    .split("\n")
    .filter((l) => l.startsWith("data: {"))
    .map((l) => JSON.parse(l.slice(6)));
  return {
    finish: chunks.map((c) => c.choices?.[0]?.finish_reason).find((f) => f) ?? null,
    error: chunks.find((c) => c.error && !c.choices)?.error ?? null,
  };
};
const blocksOf = (m: Json) => (m?.content || []).map((b: Json) => b.type).join(",");

// ---- a full context window after thinking alone ---------------------------------------------
{
  const { message, error } = await sdk(
    await clientSse([thinking("Long."), ...closing("MODEL_CONTEXT_WINDOW_EXCEEDED")], {
      claude: true,
    })
  );
  check(
    "a full context window after thinking alone: the thinking block, stop_reason model_context_window_exceeded",
    !!message &&
      !error &&
      message.stop_reason === "model_context_window_exceeded" &&
      blocksOf(message) === "thinking",
    JSON.stringify({ blocks: blocksOf(message), stop: message?.stop_reason, error })
  );
}

// ---- stop reasons ------------------------------------------------------------------------------
{
  warnings.length = 0;
  const { message } = await sdk(
    await clientSse([text("Part of it"), ...closing("MODEL_CONTEXT_WINDOW_EXCEEDED")], {
      claude: true,
    })
  );
  const oa = await openaiFinish([text("Part of it"), ...closing("MODEL_CONTEXT_WINDOW_EXCEEDED")]);
  check(
    "a full context window after text: Claude stop_reason model_context_window_exceeded, OpenAI finish_reason length",
    message?.stop_reason === "model_context_window_exceeded" && oa.finish === "length",
    JSON.stringify({ claude: message?.stop_reason, openai: oa.finish })
  );
  warnings.length = 0;
  const odd = await sdk(
    await clientSse([text("Answer."), ...closing("SOMETHING_NEW")], { claude: true })
  );
  const lines = warnings.filter((w) => /unknown stop reason/.test(w));
  check(
    "an unknown stop reason: the answer finishes as before (end_turn) and one line names the reason and the frame counts",
    odd.message?.stop_reason === "end_turn" &&
      lines.length === 1 &&
      /unknown stop reason SOMETHING_NEW \(sent as stop\): frames \{"assistantResponseEvent":1,"metadataEvent":1/.test(
        lines[0]
      ),
    JSON.stringify(lines)
  );
  warnings.length = 0;
  await sdk(
    await clientSse([text("Answer."), ...closing('BAD "quoted" text with words')], { claude: true })
  );
  const cleaned = warnings.filter((w) => /unknown stop reason/.test(w));
  check(
    "an unknown stop reason is logged by structure only (Kiro's enum word, nothing else of it)",
    cleaned.length === 1 && !/quoted|words/.test(cleaned[0]),
    JSON.stringify(cleaned)
  );
  const known: Array<[string, Uint8Array[], string, string]> = [
    ["END_TURN", [text("a"), ...closing("END_TURN")], "end_turn", "stop"],
    [
      "TOOL_USE",
      [...tool("toolu_bdrk_01CCCCCCCCCCCCCCCCCCCCCCCC"), ...closing("TOOL_USE")],
      "tool_use",
      "tool_calls",
    ],
    ["MAX_TOKENS", [text("a"), ...closing("MAX_TOKENS")], "max_tokens", "length"],
    ["CONTENT_FILTERED", [text("a"), ...closing("CONTENT_FILTERED")], "refusal", "content_filter"],
    [
      "GUARDRAIL_INTERVENED",
      [text("a"), ...closing("GUARDRAIL_INTERVENED")],
      "refusal",
      "content_filter",
    ],
  ];
  for (const [reason, frames, claudeStop, openaiStop] of known) {
    warnings.length = 0;
    const { message } = await sdk(await clientSse(frames, { claude: true }));
    const oa = await openaiFinish(frames);
    check(
      `known stop reason ${reason}: ${claudeStop} / ${openaiStop} as before, nothing logged as unknown`,
      message?.stop_reason === claudeStop &&
        oa.finish === openaiStop &&
        !warnings.some((w) => /unknown stop reason/.test(w)),
      JSON.stringify({ claude: message?.stop_reason, openai: oa.finish, warnings })
    );
  }
}

if (failed) process.exitCode = 1;
