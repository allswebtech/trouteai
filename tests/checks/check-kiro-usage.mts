// Check that Kiro's context-usage percentage becomes the token total of the model's own window
// (1M for Claude Opus/Sonnet 5.x), so Claude Code sees the real size and compacts in time.
// Run from the repository root: DATA_DIR=$(mktemp -d) npx tsx --tsconfig tsconfig.json tests/checks/check-kiro-usage.mts
import { KiroExecutor } from "../../open-sse/executors/kiro.ts";
import { crc32 } from "../../open-sse/executors/kiro/eventstream.ts";

const enc = new TextEncoder();
// One AWS event-stream frame: prelude (total, headers length, CRC), string headers, payload, CRC.
function frame(eventType: string, payload: unknown): Uint8Array {
  const headerBytes: number[] = [];
  for (const [name, value] of [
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

async function promptTokens(model: string, percent: number): Promise<number | null> {
  const frames = [
    frame("assistantResponseEvent", { content: "hello" }),
    frame("contextUsageEvent", { contextUsagePercentage: percent }),
  ];
  const upstream = new Response(
    new ReadableStream({
      start(c) {
        for (const f of frames) c.enqueue(f);
        c.close();
      },
    })
  );
  const executor = new KiroExecutor();
  const sse = await executor.transformEventStreamToSSE(upstream, model).text();
  const usages = [...sse.matchAll(/"usage":(\{[^}]*\})/g)].map((m) => JSON.parse(m[1]));
  return usages.length ? usages[usages.length - 1] : null;
}

let failed = 0;
for (const [model, percent, want] of [
  ["claude-opus-5.5", 50, 500000],
  ["claude-sonnet-5", 10, 100000],
  ["claude-haiku-4.5", 50, 100000],
  ["some-unknown-kiro-model", 50, 100000],
] as const) {
  // Kiro's share already includes the answer (measured 2026-11-10), so it is the total; the
  // input is the total minus the output estimate.
  const usage = await promptTokens(model, percent);
  const total = Number(usage?.total_tokens);
  const got = Number(usage?.prompt_tokens);
  const out = Number(usage?.completion_tokens);
  const ok = total === want && got === want - out && out > 0;
  if (!ok) failed++;
  console.log(
    `${ok ? "PASS" : "FAIL"}  ${model} at ${percent}%: total ${total} (want ${want}) = prompt ${got} + output ${out}`
  );
}
// Kiro's credits (meteringEvent) go into the log line of the answer, never to the client.
{
  const logged: string[] = [];
  const realLog = console.log;
  console.log = (...args: unknown[]) => void logged.push(args.map(String).join(" "));
  const frames = [
    frame("assistantResponseEvent", { content: "hello" }),
    frame("metadataEvent", { stopReason: "END_TURN" }),
    frame("contextUsageEvent", { contextUsagePercentage: 1 }),
    frame("meteringEvent", { unit: "credit", unitPlural: "credits", usage: 0.1849 }),
  ];
  const upstream = () =>
    new Response(
      new ReadableStream({
        start(c) {
          for (const f of frames) c.enqueue(f);
          c.close();
        },
      })
    );
  const openai = await new KiroExecutor()
    .transformEventStreamToSSE(upstream(), "claude-opus-5.5")
    .text();
  const claude = await new KiroExecutor()
    .transformEventStreamToSSE(upstream(), "claude-opus-5.5", { answerFormat: "claude" })
    .text();
  console.log = realLog;
  const ok =
    logged.filter((l) => l === "[Kiro] claude-opus-5.5 credits=0.1849").length === 2 &&
    !/credit|0\.1849/.test(openai + claude);
  if (!ok) failed++;
  console.log(
    `${ok ? "PASS" : "FAIL"}  Kiro's credits are logged once per answer (both writers) and never sent to the client: ${JSON.stringify(logged)}`
  );
}
// An answer whose attempts asked two models (refused twice, then the fallback model answered):
// the credits line names the models in order, the one that did the work last.
{
  const logged: string[] = [];
  const realLog = console.log;
  const realFetch = globalThis.fetch;
  const LINE =
    "<thinking_mode>enabled</thinking_mode><max_thinking_length>32000</max_thinking_length>";
  const refused = [
    frame("reasoningContentEvent", { text: "thinking" }),
    frame("reasoningContentEvent", { signature: "SIG" }),
    frame("metadataEvent", {
      stopReason: "CONTENT_FILTERED",
      stopDetails: { refusal: { category: "REASONING_EXTRACTION", explanation: "no" } },
    }),
    frame("contextUsageEvent", { contextUsagePercentage: 1 }),
  ];
  const answered = [
    frame("assistantResponseEvent", { content: "hello" }),
    frame("metadataEvent", { stopReason: "END_TURN" }),
    frame("contextUsageEvent", { contextUsagePercentage: 1 }),
    frame("meteringEvent", { unit: "credit", unitPlural: "credits", usage: 1.5 }),
  ];
  const answers = [refused, refused, answered];
  let i = 0;
  const sentFields: string[] = [];
  const sentLines: boolean[] = [];
  const { initTranslators, translateRequest } = await import("../../open-sse/translator/index.ts");
  await initTranslators();
  // The request as the Claude translator builds it for a client that allows 64 000 tokens at the
  // highest effort (the shape of a real twelve-minute request), with the thinking line.
  const built = translateRequest(
    "claude",
    "kiro",
    "claude-opus-5.5",
    {
      model: "claude-opus-5.5",
      max_tokens: 64000,
      stream: true,
      thinking: { type: "adaptive" },
      output_config: { effort: "max" },
      messages: [{ role: "user", content: "hi" }],
    },
    true,
    { accessToken: "t", providerSpecificData: {} },
    "kiro"
  ) as any;
  const user = built.conversationState.currentMessage.userInputMessage;
  if (!String(user.content).includes("<thinking_mode>")) {
    user.content = `${LINE}\n\n${user.content}`;
  }
  globalThis.fetch = (async (_u: unknown, init: { body?: string } = {}) => {
    const sent = JSON.parse(String(init.body));
    sentFields.push(JSON.stringify(sent.additionalModelRequestFields));
    sentLines.push(
      String(sent.conversationState.currentMessage.userInputMessage.content).includes(
        "<thinking_mode>"
      )
    );
    return new Response(
      new ReadableStream({
        start(c) {
          for (const f of answers[i++]) c.enqueue(f);
          c.close();
        },
      }),
      { status: 200 }
    );
  }) as never;
  console.log = (...args: unknown[]) => void logged.push(args.map(String).join(" "));
  try {
    const { response } = (await new KiroExecutor().execute({
      model: "claude-opus-5.5",
      body: built,
      stream: true,
      credentials: {
        accessToken: "t",
        providerSpecificData: { profileArn: "arn:aws:codewhisperer:us-east-1:1:profile/X" },
      },
      log: { warn() {}, info() {}, debug() {}, error() {} },
      clientResponseFormat: "claude",
    } as never)) as { response: Response };
    await response.text();
  } finally {
    console.log = realLog;
    globalThis.fetch = realFetch;
  }
  const sameLimits =
    sentFields.length === 3 &&
    sentFields.every((f) => f === sentFields[0]) &&
    JSON.parse(sentFields[0] || "{}").max_tokens === 64000 &&
    sentLines.join(",") === "true,false,false";
  if (!sameLimits) failed++;
  console.log(
    `${sameLimits ? "PASS" : "FAIL"}  every attempt (the first, the ask without the thinking line, the fallback model) carries the first attempt's thinking and limits (max_tokens 64000 as the client allowed); the line only in the first: ${sentFields[0]} ${sentLines.join(",")}`
  );
  const lines = logged.filter((l) => l.startsWith("[Kiro]") && l.includes("credits="));
  const ok =
    i === 3 &&
    lines.length === 1 &&
    lines[0] === "[Kiro] claude-opus-5.5 > claude-opus-4.8 credits=1.5";
  if (!ok) failed++;
  console.log(
    `${ok ? "PASS" : "FAIL"}  refused twice, then the fallback model answered: the credits line names the models in order, the one that answered last: ${JSON.stringify(lines)}`
  );
}
console.log(failed ? `\n${failed} failed` : "\nall passed");
process.exit(failed ? 1 : 0);
