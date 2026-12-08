// What the gateway sends to Kiro for the first three requests of one Claude Code conversation,
// recorded by a stand-in upstream (a replaced fetch): request 1 (the person's first message),
// request 2 (the result of the first tool call) and request 3 (the person's next message).
// Kiro reports no cache figures, so the only lever the gateway has is to send the same prefix:
//   - the conversation id and the tool list are the same in all three;
//   - each request's history starts with the history of the request before, byte for byte
//     (the system turn, the long tool documentation and the "(empty)" answer after it);
//   - the system turn carries no line that changes per request: no date line, and not Claude
//     Code's billing line, whose value changes on every request;
//   - request 1's current message, as it was sent (with the thinking line and the date line), is
//     request 2's third history turn: Kiro reuses a request only up to the end of its current
//     message, so the copy must be byte-equal;
//   - no line changes per request: the date line names the day, not the moment.
// Fake data only; no network. Run from the repository root:
//   sh tests/checks/run.sh check-g7-second-request.mts
for (const level of ["log", "info", "debug", "warn", "error"] as const) console[level] = () => {};
const print = (line: string) => process.stdout.write(`${line}\n`);

const { initTranslators, translateRequest } = await import("../../open-sse/translator/index.ts");
const { KiroExecutor } = await import("../../open-sse/executors/kiro.ts");
const { crc32 } = await import("../../open-sse/executors/kiro/eventstream.ts");
await initTranslators();

const enc = new TextEncoder();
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

// Claude Code's request shape: a billing line whose value changes on every request, the system
// prompt with the day's date, a tool with a description over Kiro's limit, cache marks that move.
const system = (cch: string) => [
  {
    type: "text",
    text: `x-anthropic-billing-header: cc_version=9.9.9.abc; cc_entrypoint=cli; cch=${cch};`,
  },
  { type: "text", text: "You are a coding assistant made up for this check." },
  {
    type: "text",
    text: "Work in the project folder.\nToday's date is 2026-01-02.\nAnswer briefly.",
    cache_control: { type: "ephemeral" },
  },
];
const tools = [
  {
    name: "Bash",
    description: "Runs a shell command. " + "Long usage notes. ".repeat(700),
    input_schema: {
      type: "object",
      properties: { command: { type: "string" } },
      required: ["command"],
    },
  },
  {
    name: "Read",
    description: "Reads a file.",
    input_schema: {
      type: "object",
      properties: { file_path: { type: "string" } },
      required: ["file_path"],
    },
  },
];
const firstUser = (marked: boolean) => ({
  role: "user",
  content: [
    { type: "text", text: "<system-reminder>\nThe project notes, made up.\n</system-reminder>" },
    {
      type: "text",
      text: "List the files of the project.",
      ...(marked ? { cache_control: { type: "ephemeral" } } : {}),
    },
  ],
});
const toolCall = {
  role: "assistant",
  content: [
    { type: "thinking", thinking: "I will list them.", signature: "made-up-signature" },
    { type: "tool_use", id: "toolu_01", name: "Bash", input: { command: "ls" } },
  ],
};
const toolResult = (marked: boolean) => ({
  role: "user",
  content: [
    {
      type: "tool_result",
      tool_use_id: "toolu_01",
      content: "a.txt\nb.txt",
      ...(marked ? { cache_control: { type: "ephemeral" } } : {}),
    },
  ],
});
const answer = { role: "assistant", content: [{ type: "text", text: "There are two files." }] };
const nextUser = {
  role: "user",
  content: [{ type: "text", text: "Now read a.txt.", cache_control: { type: "ephemeral" } }],
};
const base = {
  model: "claude-opus-5-5",
  max_tokens: 64000,
  stream: true,
  thinking: { type: "adaptive" },
  output_config: { effort: "xhigh" },
  tools,
};
const bodies = [
  { ...base, system: system("1a2b3"), messages: [firstUser(true)] },
  { ...base, system: system("4c5d6"), messages: [firstUser(false), toolCall, toolResult(true)] },
  {
    ...base,
    system: system("7e8f9"),
    messages: [firstUser(false), toolCall, toolResult(false), answer, nextUser],
  },
];

// The stand-in upstream: records each body the gateway sends and answers a short text.
const sent: Array<Record<string, any>> = [];
const realFetch = globalThis.fetch;
globalThis.fetch = (async (_url: unknown, init: { body?: string } = {}) => {
  sent.push(JSON.parse(String(init.body)));
  const frames = [
    frame("assistantResponseEvent", { content: "ok" }),
    frame("metadataEvent", { stopReason: "END_TURN" }),
    frame("contextUsageEvent", { contextUsagePercentage: 1 }),
    frame("meteringEvent", { unit: "credit", unitPlural: "credits", usage: 0.5 }),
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

const credentials = {
  accessToken: "made-up",
  providerSpecificData: { profileArn: "arn:aws:codewhisperer:us-east-1:1:profile/MADEUP" },
};
try {
  for (const body of bodies) {
    // A new millisecond for each request: nothing of the request may depend on it.
    await new Promise((r) => setTimeout(r, 5));
    const built = translateRequest(
      "claude",
      "kiro",
      "claude-opus-5.5",
      structuredClone(body),
      true,
      credentials,
      "kiro",
      null,
      { preCompressionBody: structuredClone(body) }
    );
    const { response } = (await new KiroExecutor().execute({
      model: "claude-opus-5.5",
      body: built,
      stream: true,
      credentials,
      log: { warn() {}, info() {}, debug() {}, error() {} },
      clientResponseFormat: "claude",
    } as never)) as { response: Response };
    await response.text();
  }
} finally {
  globalThis.fetch = realFetch;
}

let failed = 0;
function check(ok: boolean, name: string, detail = "") {
  if (!ok) failed++;
  print(`${ok ? "PASS" : "FAIL"}  ${name}${ok || !detail ? "" : `: ${detail}`}`);
}

const state = (i: number) => sent[i]?.conversationState ?? {};
const history = (i: number): unknown[] => state(i).history ?? [];
const current = (i: number): string =>
  String(state(i).currentMessage?.userInputMessage?.content ?? "");
const toolsOf = (i: number) =>
  JSON.stringify(state(i).currentMessage?.userInputMessage?.userInputMessageContext?.tools ?? null);
const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);
const TIME_LINE = /^\[Context: Current date is \d{4}-\d\d-\d\d \(UTC\)\]\n\n/;
const THINKING_LINE =
  /^<thinking_mode>enabled<\/thinking_mode><max_thinking_length>\d+<\/max_thinking_length>\n\n/;
const withoutLines = (text: string) => text.replace(THINKING_LINE, "").replace(TIME_LINE, "");

check(sent.length === 3, "the stand-in upstream got three requests", String(sent.length));
check(
  !!state(0).conversationId &&
    state(0).conversationId === state(1).conversationId &&
    state(1).conversationId === state(2).conversationId,
  "the three requests carry one conversation id",
  [0, 1, 2].map((i) => state(i).conversationId).join(" ")
);
check(
  toolsOf(0) !== "null" && toolsOf(0) === toolsOf(1) && toolsOf(1) === toolsOf(2),
  "the tool list is the same in the three requests"
);
const systemTurn = JSON.stringify(history(0)[0] ?? "");
check(
  systemTurn.includes("You are a coding assistant made up") &&
    systemTurn.includes("# Tool Documentation") &&
    !/Current (?:date|time) is|thinking_mode|billing-header|cch=/.test(systemTurn),
  "the system turn holds the system prompt and the tool documentation, and no date, thinking or billing line"
);
check(
  history(0).length === 2 && same(history(1).slice(0, 2), history(0)),
  "request 2 starts with the history of request 1 byte for byte (system turn and its answer)",
  `${history(0).length} turns before`
);
check(
  history(1).length > 0 && same(history(2).slice(0, history(1).length), history(1)),
  "request 3 starts with the history of request 2 byte for byte"
);
check(
  TIME_LINE.test(current(0).replace(THINKING_LINE, "")) && THINKING_LINE.test(current(0)),
  "the thinking line and the date line are at the start of request 1's current message",
  current(0).slice(0, 120)
);
const firstTurn = (history(1)[2] as { userInputMessage?: { content?: string } } | undefined)
  ?.userInputMessage?.content;
check(
  typeof firstTurn === "string" &&
    firstTurn === current(0) &&
    withoutLines(firstTurn) !== firstTurn,
  "request 1's current message, with its two lines, is request 2's third history turn, as sent",
  JSON.stringify(firstTurn).slice(0, 120)
);
check(
  !/Current time is/.test(JSON.stringify(sent.map((_, i) => state(i)))),
  "no request carries a time of day"
);
check(
  TIME_LINE.test(current(2).replace(THINKING_LINE, "")) &&
    current(2).replace(THINKING_LINE, "").replace(TIME_LINE, "") === "Now read a.txt." &&
    current(0).match(/Current date is [^\]]*/)?.[0] ===
      current(2).match(/Current date is [^\]]*/)?.[0],
  "request 3's current message has the same date line as request 1's",
  current(2).slice(0, 160)
);

print(failed === 0 ? "every check passed" : `${failed} check(s) failed`);
process.exit(failed === 0 ? 0 : 1);
