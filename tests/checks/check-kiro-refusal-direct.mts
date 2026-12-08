// Section 20 of check-kiro-refusal.mts (a refusal after a long thinking block) on the DIRECT path:
// a Claude Messages client (clientResponseFormat claude) and a request of the Claude translator
// (_answerFormat). The thinking reaches the client as it comes; a REASONING_EXTRACTION refusal is
// asked once more without the thinking line (then of the fallback model) in the same message.
// No network: fetch is replaced by canned Kiro answers. Run from the repository root:
//   sh tests/checks/run.sh check-kiro-refusal-direct.mts
import { KiroExecutor } from "../../open-sse/executors/kiro.ts";
import { crc32 } from "../../open-sse/executors/kiro/eventstream.ts";

const enc = new TextEncoder();
function frame(eventType: string, payload: unknown, headers?: string[][]): Uint8Array {
  const headerBytes: number[] = [];
  for (const [name, value] of headers || [
    [":event-type", eventType],
    [":message-type", "event"],
    [":content-type", "application/json"],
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
const concat = (parts: Uint8Array[]) => {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let o = 0;
  for (const p of parts) {
    out.set(p, o);
    o += p.length;
  }
  return out;
};
// A body delivered in pieces of `size` bytes, so frames are split across network chunks.
function chunked(bytes: Uint8Array, size: number): ReadableStream<Uint8Array> {
  let o = 0;
  return new ReadableStream({
    pull(c) {
      if (o >= bytes.length) return c.close();
      c.enqueue(bytes.subarray(o, o + size));
      o += size;
    },
  });
}

const refusal = (category: string) =>
  concat([
    frame("metadataEvent", {
      stopDetails: {
        refusal: {
          category,
          explanation:
            "The selected model cannot continue this conversation. Please select a different model.",
        },
      },
      stopReason: "CONTENT_FILTERED",
    }),
    frame("contextUsageEvent", { contextUsagePercentage: 4.9 }),
  ]);
const answer = (text: string, stopReason = "END_TURN") =>
  concat([
    frame("reasoningContentEvent", { text: "thinking about it" }),
    frame("assistantResponseEvent", { content: text.slice(0, 5) }),
    frame("assistantResponseEvent", { content: text.slice(5) }),
    frame("metadataEvent", { stopReason }),
    frame("contextUsageEvent", { contextUsagePercentage: 1 }),
    frame("meteringEvent", { unit: "credit", usage: 0.1 }),
  ]);

let failed = 0;
const check = (name: string, ok: boolean, detail = "") => {
  if (!ok) failed++;
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`);
};

type Canned = { status?: number; bytes?: Uint8Array; json?: unknown };
const realFetch = globalThis.fetch;
// Runs one request through KiroExecutor with canned upstream answers (one per fetch, in order).
async function run(model: string, kiroBody: Record<string, unknown>, canned: Canned[]) {
  const sentModels: string[] = [];
  const sentKeys: string[] = [];
  const sentReasoning: boolean[] = [];
  const sentContents: string[] = [];
  let i = 0;
  globalThis.fetch = (async (_url: unknown, init: { body?: string }) => {
    const sent = JSON.parse(String(init?.body || "{}"));
    sentModels.push(sent?.conversationState?.currentMessage?.userInputMessage?.modelId || "?");
    sentKeys.push(Object.keys(sent).sort().join(","));
    sentContents.push(String(sent?.conversationState?.currentMessage?.userInputMessage?.content));
    sentReasoning.push(
      (sent?.conversationState?.history || []).some(
        (h: any) => h?.assistantResponseMessage?.reasoningContent
      )
    );
    const c = canned[Math.min(i++, canned.length - 1)];
    if (c.json) return new Response(JSON.stringify(c.json), { status: c.status || 400 });
    return new Response(chunked(c.bytes as Uint8Array, 37), { status: 200 });
  }) as never;
  const warnings: string[] = [];
  try {
    const result = await new KiroExecutor().execute({
      model,
      body: kiroBody,
      stream: true,
      credentials: {
        accessToken: "t",
        providerSpecificData: {
          profileArn: "arn:aws:codewhisperer:us-east-1:1:profile/X",
          authMethod: "builder-id",
        },
      },
      log: { warn: (_tag: string, msg: string) => warnings.push(msg) },
      clientResponseFormat: "claude",
    } as never);
    const sse = await result.response.text();
    let text = "";
    let reasoning = "";
    let signature = "";
    let answerModel = "";
    let finish = "";
    let stopSequence: string | undefined;
    let usage: Record<string, number> | undefined;
    for (const line of sse.split("\n")) {
      if (!line.startsWith("data: {")) continue;
      const j = JSON.parse(line.slice(6));
      if (j.type === "message_start") answerModel = j.message?.model || "";
      if (j.type === "content_block_delta" && j.delta?.type === "text_delta") text += j.delta.text;
      if (j.type === "content_block_delta" && j.delta?.type === "thinking_delta")
        reasoning += j.delta.thinking;
      if (j.type === "content_block_delta" && j.delta?.type === "signature_delta")
        signature += j.delta.signature;
      if (j.type === "message_delta") {
        const sr = j.delta?.stop_reason;
        finish =
          sr === "end_turn"
            ? "stop"
            : sr === "refusal"
              ? "content_filter"
              : sr === "max_tokens"
                ? "length"
                : String(sr);
        stopSequence = j.delta?.stop_sequence ?? undefined;
        usage = j.usage;
      }
    }
    const doneCount =
      sse.includes("event: message_stop") && !sse.includes("chat.completion.chunk") ? 1 : 0;
    return {
      status: result.response.status,
      answeringHeader: result.response.headers.get("x-trouteai-answering-model"),
      sse,
      answerModel,
      text,
      reasoning,
      signature,
      finish,
      stopSequence,
      usage,
      sentModels,
      sentKeys,
      sentReasoning,
      sentContents,
      warnings,
      done: doneCount === 1,
    };
  } finally {
    globalThis.fetch = realFetch;
  }
}
const kiroBody = (modelId: string, content: string, extra: Record<string, unknown> = {}) => ({
  _answerFormat: "claude",
  conversationState: {
    chatTriggerType: "MANUAL",
    conversationId: "c",
    currentMessage: { userInputMessage: { content, modelId, origin: "AI_EDITOR", ...extra } },
    history: [],
  },
});
// 20. A refusal that comes after a long thinking block (REASONING_EXTRACTION, seen with Claude
// Code on Opus 5.5): the request is sent once more without the thinking directive and the client
// gets that answer, not a refusal that ends its session.
{
  const DIRECTIVE =
    "<thinking_mode>enabled</thinking_mode><max_thinking_length>32000</max_thinking_length>";
  const longThought = "I consider the request step by step. ".repeat(250);
  const textFrames = (text: string, size = 6) =>
    (text.match(new RegExp(`.{1,${size}}`, "gs")) || []).map((t) =>
      frame("assistantResponseEvent", { content: t })
    );
  const reasoningFrames = (text: string) => [
    ...(text.match(/.{1,8}/gs) || []).map((t) => frame("reasoningContentEvent", { text: t })),
    frame("reasoningContentEvent", { signature: "SIG".repeat(300) }),
  ];
  const thinkThenRefuse = (category = "REASONING_EXTRACTION") =>
    concat([
      ...reasoningFrames(longThought),
      refusal(category),
      frame("meteringEvent", { unit: "credit", usage: 0.1 }),
    ]);
  const thinkingBody = (modelId: string, text = "fix the bug") => ({
    ...kiroBody(modelId, `${DIRECTIVE}\n\n${text}`),
    additionalModelRequestFields: {
      output_config: { effort: "high" },
      thinking: { type: "adaptive", display: "summarized" },
    },
  });

  const r = await run("claude-opus-5.5", thinkingBody("claude-opus-5.5"), [
    { bytes: thinkThenRefuse() },
    { bytes: answer("RETRY-OK") },
  ]);
  check(
    "[direct path, Claude client] refusal after 9 000 characters of thinking: asked once more without the directive, the client gets the answer (stop), not a refusal",
    r.status === 200 &&
      r.text === "RETRY-OK" &&
      r.finish === "stop" &&
      !r.sse.includes("content_filter") &&
      r.done &&
      r.sentModels.join(",") === "claude-opus-5.5,claude-opus-5.5" &&
      r.sentContents[0].startsWith("<thinking_mode>") &&
      !r.sentContents[1].includes("<thinking_mode>") &&
      r.sentContents[1].endsWith("fix the bug"),
    JSON.stringify({
      text: r.text,
      finish: r.finish,
      sent: r.sentModels,
      second: r.sentContents[1]?.slice(0, 60),
    })
  );
  // The thinking streams as it comes, so the refused attempt's thinking has reached the client
  // before the refusal: its block is closed without the signature, and the answer's own thinking
  // follows in a block of its own.
  const thinkingBlocks = r.sse
    .split("\n")
    .filter((l) => l.startsWith("data: ") && l.includes('"content_block_start"'))
    .map((l) => JSON.parse(l.slice(6)).content_block?.type);
  check(
    "[direct path, Claude client] the refused attempt's signature never reaches the client: its thinking (already shown) is closed unsigned, the answer's own thinking follows in its own block",
    r.reasoning === longThought + "thinking about it" &&
      !r.sse.includes("SIGSIGSIG") &&
      thinkingBlocks.join(",") === "thinking,thinking,text",
    `reasoning ${r.reasoning.length} chars, blocks ${thinkingBlocks.join(",")}`
  );
  check(
    "[direct path, Claude client] the second ask is logged once, with the thinking it dropped",
    r.warnings.length === 1 &&
      /REASONING_EXTRACTION, \d+ chars of thinking dropped/.test(r.warnings[0] || ""),
    r.warnings.join(" | ")
  );

  const twice = await run("claude-opus-5.5", thinkingBody("claude-opus-5.5"), [
    { bytes: thinkThenRefuse() },
    { bytes: thinkThenRefuse() },
    { bytes: answer("FALLBACK-OK") },
  ]);
  check(
    "[direct path, Claude client] refused again without the directive: the fallback model answers (also without it)",
    twice.text === "FALLBACK-OK" &&
      twice.finish === "stop" &&
      twice.sentModels.join(",") === "claude-opus-5.5,claude-opus-5.5,claude-opus-4.8" &&
      !twice.sentContents[2].includes("<thinking_mode>"),
    JSON.stringify({ text: twice.text, sent: twice.sentModels })
  );
  const cyber = await run("claude-opus-5.5", thinkingBody("claude-opus-5.5"), [
    { bytes: thinkThenRefuse("CYBER") },
    { bytes: answer("FALLBACK-OK") },
  ]);
  check(
    "[direct path, Claude client] another category after thinking on a model with a fallback: unchanged to the client, one request",
    cyber.sentModels.length === 1 &&
      cyber.finish === "content_filter" &&
      cyber.reasoning === longThought &&
      cyber.text === "",
    JSON.stringify({ finish: cyber.finish, sent: cyber.sentModels })
  );

  const busy = await run("claude-opus-5.5", thinkingBody("claude-opus-5.5"), [
    { bytes: thinkThenRefuse() },
    { status: 429, json: { message: "Too many requests", reason: "THROTTLING" } },
    { bytes: answer("FALLBACK-OK") },
  ]);
  check(
    "[direct path, Claude client] the ask without the directive answers 429: the fallback model is asked (without it) and answers",
    busy.text === "FALLBACK-OK" &&
      busy.finish === "stop" &&
      busy.sentModels.join(",") === "claude-opus-5.5,claude-opus-5.5,claude-opus-4.8" &&
      !busy.sentContents[2].includes("<thinking_mode>"),
    JSON.stringify({ text: busy.text, finish: busy.finish, sent: busy.sentModels })
  );
  const busyNoFallback = await run("claude-haiku-5.5", thinkingBody("claude-haiku-5.5"), [
    { bytes: thinkThenRefuse() },
    { status: 429, json: { message: "Too many requests", reason: "THROTTLING" } },
  ]);
  check(
    "[direct path, Claude client] the ask without the directive answers 429 and the model has no fallback: the refusal, two requests",
    busyNoFallback.finish === "content_filter" &&
      busyNoFallback.text === "" &&
      busyNoFallback.sentModels.length === 2,
    JSON.stringify({ finish: busyNoFallback.finish, sent: busyNoFallback.sentModels })
  );

  const inline = await run("claude-opus-5.5", thinkingBody("claude-opus-5.5"), [
    {
      bytes: concat([
        ...textFrames(`<thinking>${longThought}</thinking>`),
        refusal("REASONING_EXTRACTION"),
      ]),
    },
    { bytes: answer("RETRY-OK") },
  ]);
  check(
    "[direct path, Claude client] inline <thinking> text, then the refusal: asked once more as well",
    inline.text === "RETRY-OK" && inline.finish === "stop" && inline.sentModels.length === 2,
    JSON.stringify({ text: inline.text.slice(0, 40), finish: inline.finish })
  );

  const other = await run("claude-haiku-5.5", thinkingBody("claude-haiku-5.5"), [
    { bytes: thinkThenRefuse("CYBER") },
  ]);
  check(
    "[direct path, Claude client] another category on a model without a fallback: the thinking and the refusal reach the client unchanged, one request",
    other.sentModels.length === 1 &&
      other.finish === "content_filter" &&
      other.reasoning === longThought &&
      other.text === "",
    JSON.stringify({ finish: other.finish, reasoning: other.reasoning.length })
  );

  const afterText = await run("claude-opus-5.5", thinkingBody("claude-opus-5.5"), [
    {
      bytes: concat([
        ...reasoningFrames("short thought"),
        frame("assistantResponseEvent", { content: "Visible start. " }),
        refusal("REASONING_EXTRACTION"),
      ]),
    },
  ]);
  check(
    "[direct path, Claude client] a refusal after visible text stays a refusal (the text is kept, no second request)",
    afterText.text === "Visible start. " &&
      afterText.finish === "content_filter" &&
      afterText.sentModels.length === 1,
    JSON.stringify({ text: afterText.text, finish: afterText.finish })
  );

  const normal = await run("claude-opus-5.5", thinkingBody("claude-opus-5.5"), [
    {
      bytes: concat([
        ...reasoningFrames(longThought),
        frame("assistantResponseEvent", { content: "The answer." }),
        frame("metadataEvent", { stopReason: "END_TURN" }),
        frame("contextUsageEvent", { contextUsagePercentage: 1 }),
      ]),
    },
  ]);
  check(
    "[direct path, Claude client] a normal answer after long thinking: every character of thinking and answer, one request",
    normal.reasoning === longThought &&
      normal.text === "The answer." &&
      normal.finish === "stop" &&
      normal.sentModels.length === 1 &&
      normal.signature === "SIG".repeat(300),
    `${normal.reasoning.length}/${longThought.length}`
  );
}

console.log(failed ? `${failed} failed` : "all passed");
process.exit(failed ? 1 : 0);
