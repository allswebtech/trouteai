// TRouteAI's thinking line (`<thinking_mode>enabled</thinking_mode>...`) at the start of the
// current message: found, taken out for the second ask after a REASONING_EXTRACTION refusal, and
// left out of the helper prompt key, also on a turn of tool results only, whose content is the
// line alone (nothing after it). The real service accepts an empty content with tool results.
// Fake data only; no network. Run from the repository root:
//   sh tests/checks/run.sh check-kiro-thinking-line.mts
for (const level of ["log", "info", "debug", "warn", "error"] as const) console[level] = () => {};
const { KiroExecutor, kiroHelperPromptKey } = await import("../../open-sse/executors/kiro.ts");
const { crc32 } = await import("../../open-sse/executors/kiro/eventstream.ts");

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
const LINE =
  "<thinking_mode>enabled</thinking_mode><max_thinking_length>32000</max_thinking_length>";
const refusedAfterThinking = [
  frame("reasoningContentEvent", { text: "I look at the tool result." }),
  frame("reasoningContentEvent", { signature: "SIG" }),
  frame("metadataEvent", {
    stopReason: "CONTENT_FILTERED",
    stopDetails: { refusal: { category: "REASONING_EXTRACTION", explanation: "no" } },
  }),
  frame("contextUsageEvent", { contextUsagePercentage: 1 }),
];
const answer = [
  frame("assistantResponseEvent", { content: "The file says apple." }),
  frame("metadataEvent", { stopReason: "END_TURN" }),
  frame("contextUsageEvent", { contextUsagePercentage: 1 }),
  frame("meteringEvent", { unit: "credit", usage: 0.1 }),
];
const stream = (frames: Uint8Array[]) =>
  new ReadableStream<Uint8Array>({
    start(c) {
      for (const f of frames) c.enqueue(f);
      c.close();
    },
  });

for (const answerFormat of ["claude", "openai"]) {
  const sent: Json[] = [];
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async (_u: unknown, init: { body?: string } = {}) => {
    sent.push(JSON.parse(String(init.body)));
    return new Response(stream(sent.length === 1 ? refusedAfterThinking : answer), { status: 200 });
  }) as never;
  let text = "";
  try {
    const { response } = (await new KiroExecutor().execute({
      model: "claude-opus-5.5",
      body: {
        ...(answerFormat === "claude" ? { _answerFormat: "claude" } : {}),
        conversationState: {
          chatTriggerType: "MANUAL",
          conversationId: "c",
          currentMessage: {
            userInputMessage: {
              content: LINE,
              modelId: "claude-opus-5.5",
              origin: "AI_EDITOR",
              userInputMessageContext: {
                toolResults: [
                  { toolUseId: "toolu_bdrk_01A", status: "success", content: [{ text: "apple" }] },
                ],
              },
            },
          },
          // An earlier step of the agent: its turn of tool results only, as it was sent (the line alone).
          history: [
            {
              userInputMessage: {
                content: LINE,
                modelId: "claude-opus-5.5",
                origin: "AI_EDITOR",
                userInputMessageContext: {
                  toolResults: [{ toolUseId: "toolu_bdrk_00Z", status: "success", content: [{ text: "pear" }] }],
                },
              },
            },
            { assistantResponseMessage: { content: "Reading the next file." } },
          ],
        },
      },
      stream: true,
      credentials: {
        accessToken: "t",
        providerSpecificData: { profileArn: "arn:aws:codewhisperer:us-east-1:1:profile/X" },
      },
      log: { warn() {}, info() {}, debug() {}, error() {} },
      clientResponseFormat: answerFormat,
    } as never)) as { response: Response };
    text = await response.text();
  } finally {
    globalThis.fetch = realFetch;
  }
  const second = sent[1]?.conversationState?.currentMessage?.userInputMessage;
  const earlier = (i: number) => sent[i]?.conversationState?.history?.[0]?.userInputMessage;
  check(
    `${answerFormat} client: the first ask keeps the line on the history copy of an earlier turn of tool results only; the second ask goes without it there too`,
    earlier(0)?.content === LINE && earlier(1)?.content === "" && earlier(1)?.userInputMessageContext?.toolResults?.length === 1,
    JSON.stringify({ first: earlier(0)?.content, second: earlier(1)?.content })
  );
  check(
    `${answerFormat} client, a turn of tool results only whose content is the thinking line alone: the refusal after thinking is asked once more without the line (content ""), the tool results kept, and the answer follows`,
    sent.length === 2 &&
      second?.content === "" &&
      second?.userInputMessageContext?.toolResults?.length === 1 &&
      /The file says apple\./.test(text),
    JSON.stringify({ requests: sent.length, second: second?.content })
  );
}

{
  const helper = (content: string) =>
    kiroHelperPromptKey({
      conversationState: {
        currentMessage: { userInputMessage: { content, modelId: "claude-opus-5.5" } },
        history: [],
      },
    });
  const prompt = "You are a classifier of shell commands. ".repeat(120);
  const plain = helper(prompt);
  const time = "[Context: Current time is 2026-12-04T10:00:00Z]";
  check(
    "the helper prompt key is the same with and without the thinking line (and the time line, in either order)",
    plain !== "" &&
      helper(`${LINE}\n\n${prompt}`) === plain &&
      helper(`${time}\n\n${LINE}\n\n${prompt}`) === plain &&
      helper(`${LINE}\n\n${time}\n\n${prompt}`) === plain,
    plain.slice(0, 12)
  );
}

if (failed) process.exitCode = 1;
