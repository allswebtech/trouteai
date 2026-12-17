// What the gateway records to tell a slow or weak Kiro answer apart, and where a large new
// conversation starts. Fake data only; no network.
//
// 1. The thinking of a Kiro answer is counted in the usage (reasoning tokens): in the OpenAI finish
//    chunk, and in the logged usage of the Claude path (never in what the client gets).
// 2. One log line per answer gives the thinking characters and the longest wait between chunks.
// 3. A refusal is counted by masked account and request size.
// 4. The memory sample line gives rss and heap in MB.
// 5. A new large conversation avoids an account that already serves a large request.
// 6. A refusal before any content is marked (x-trouteai-refused-before-content), also when the
//    fallback model refused too or could not be asked; a normal answer, an answer of the fallback
//    model and a refusal after thinking are not. chatCore does not count a marked answer as a
//    success of the account (onRequestSuccess), and says so on its result.
//
//   sh tests/checks/run.sh check-kiro-signals.mts
import { KiroExecutor } from "../../open-sse/executors/kiro.ts";
import { crc32 } from "../../open-sse/executors/kiro/eventstream.ts";
import { kiroToClaudeResponse } from "../../open-sse/translator/response/kiro-to-claude.ts";
import { extractUsage } from "../../open-sse/utils/usageTracking.ts";
import {
  kiroRefusalCounts,
  kiroRequestSizeClass,
  noteKiroRefusal,
  resetKiroRefusalCounts,
} from "../../open-sse/executors/kiro/refusalTally.ts";
import { memorySampleLine } from "../../src/lib/memorySample.ts";
import * as leastBusy from "../../open-sse/services/combo/leastBusy.ts";
import { KIRO_REFUSED_BEFORE_CONTENT_HEADER } from "../../open-sse/executors/kiro.ts";

let failed = 0;
const check = (name: string, ok: boolean, detail = "") => {
  if (!ok) failed++;
  process.stdout.write(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}\n`);
};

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
const THINKING = "a".repeat(2500);
const answerFrames = () => [
  frame("reasoningContentEvent", { text: THINKING }),
  frame("reasoningContentEvent", { signature: "SIG" }),
  frame("assistantResponseEvent", { content: "hello" }),
  frame("metadataEvent", { stopReason: "END_TURN" }),
  frame("contextUsageEvent", { contextUsagePercentage: 1 }),
];
// The frames one by one, with a pause before the one at `pauseBefore`.
function upstream(frames: Uint8Array[], pauseBefore = -1, pauseMs = 0): Response {
  let i = 0;
  return new Response(
    new ReadableStream({
      async pull(c) {
        if (i >= frames.length) return c.close();
        if (i === pauseBefore) await new Promise((r) => setTimeout(r, pauseMs));
        c.enqueue(frames[i++]);
      },
    })
  );
}
const events = (sse: string) =>
  sse
    .split("\n")
    .filter((l) => l.startsWith("data: ") && l !== "data: [DONE]")
    .map((l) => JSON.parse(l.slice(6)));

const logged: string[] = [];
const realLog = console.log;
console.log = (...args: unknown[]) => void logged.push(args.map(String).join(" "));

// 1. Reasoning tokens.
{
  const sse = await new KiroExecutor()
    .transformEventStreamToSSE(upstream(answerFrames()), "claude-opus-5.5", {
      thinkingExpected: true,
    })
    .text();
  const finish = events(sse).find((e) => e.usage);
  const reasoning = finish?.usage?.completion_tokens_details?.reasoning_tokens;
  check(
    "OpenAI answer: the thinking is counted as reasoning tokens (2500 chars at 2.5 a token)",
    reasoning === 1000 && reasoning <= finish.usage.completion_tokens,
    JSON.stringify(finish?.usage)
  );
  check(
    "OpenAI answer: the logged usage reads those reasoning tokens",
    extractUsage(finish)?.reasoning_tokens === 1000,
    JSON.stringify(extractUsage(finish))
  );
}
{
  const sse = await new KiroExecutor()
    .transformEventStreamToSSE(upstream(answerFrames()), "claude-opus-5.5", {
      answerFormat: "claude",
      thinkingExpected: true,
    })
    .text();
  const delta = events(sse).find((e) => e.type === "message_delta");
  const state: Record<string, unknown> = {};
  const [out] = (kiroToClaudeResponse(delta, state) || []) as Array<Record<string, unknown>>;
  const usage = state.usage as Record<string, number> | null;
  check(
    "Claude answer: the logged usage has the reasoning tokens",
    usage?.reasoning_tokens === 1000,
    JSON.stringify(usage)
  );
  check(
    "Claude answer: the client gets no reasoning mark",
    !!out && !("_reasoningTokens" in out) && !JSON.stringify(out).includes("reasoning_tokens"),
    JSON.stringify(out)
  );
}
// An answer without thinking records no reasoning tokens.
{
  const frames = [
    frame("assistantResponseEvent", { content: "hello" }),
    frame("metadataEvent", { stopReason: "END_TURN" }),
    frame("contextUsageEvent", { contextUsagePercentage: 1 }),
  ];
  const sse = await new KiroExecutor()
    .transformEventStreamToSSE(upstream(frames), "claude-opus-5.5")
    .text();
  const finish = events(sse).find((e) => e.usage);
  check(
    "an answer without thinking has no reasoning tokens",
    !!finish && finish.usage.completion_tokens_details === undefined,
    JSON.stringify(finish?.usage)
  );
}

// 2. The longest gap between chunks, in the answer's log line.
{
  logged.length = 0;
  await new KiroExecutor()
    .transformEventStreamToSSE(upstream(answerFrames(), 2, 400), "claude-opus-5.5", {
      thinkingExpected: true,
    })
    .text();
  const line = logged.find((l) => l.startsWith("[Kiro] claude-opus-5.5 stream:")) || "";
  const m = line.match(/thinking (\d+) chars, longest gap between chunks ([\d.]+)s/);
  check(
    "one log line per answer with the thinking characters and the longest gap",
    !!m &&
      Number(m[1]) === 2500 &&
      Number(m[2]) >= 0.3 &&
      logged.filter((l) => l.includes(" stream: ")).length === 1,
    line
  );
}

// 3. Refusals by account and size.
{
  resetKiroRefusalCounts();
  const first = noteKiroRefusal("abcdef1234567890", 333_000, "CYBER");
  noteKiroRefusal("abcdef1234567890", 340_000, "CYBER");
  noteKiroRefusal("abcdef1234567890", 10_000, "CYBER");
  const counts = kiroRefusalCounts();
  check(
    "refusals are counted by masked account and request size",
    counts["abcdef12|200k-500k"] === 2 && counts["abcdef12|under 50k"] === 1,
    JSON.stringify(counts)
  );
  check(
    "the refusal line shows only the first eight characters of the account",
    first.includes("account abcdef12,") && !first.includes("abcdef123"),
    first
  );
  check(
    "size classes",
    kiroRequestSizeClass(0) === "unknown" && kiroRequestSizeClass(600_000) === "500k and more"
  );
  const seen: string[] = [];
  const refused = [
    frame("metadataEvent", {
      stopReason: "CONTENT_FILTERED",
      stopDetails: { refusal: { category: "CYBER", explanation: "no" } },
    }),
    frame("contextUsageEvent", { contextUsagePercentage: 1 }),
  ];
  await new KiroExecutor()
    .transformEventStreamToSSE(upstream(refused), "claude-opus-5.5", {
      onRefusalSeen: (category: string) => seen.push(category),
    })
    .text();
  check(
    "the answer stream reports every refusal it reads",
    seen.join() === "CYBER",
    JSON.stringify(seen)
  );
}

// 4. The memory sample.
{
  const line = memorySampleLine({
    rss: 512 * 1024 * 1024,
    heapUsed: 200 * 1024 * 1024,
    heapTotal: 300 * 1024 * 1024,
    external: 10 * 1024 * 1024,
    arrayBuffers: 5 * 1024 * 1024,
  });
  check(
    "the memory sample gives rss and heap in MB",
    line === "[MEMORY] rss 512 MB, heap used 200 MB of 300 MB, external 10 MB, array buffers 5 MB",
    line
  );
}

// 5. A new large conversation avoids an account that serves a large one.
{
  leastBusy.resetSlotUse();
  // alpha was used less recently than beta: the usual first pick.
  leastBusy.recordSlotUse("combo:q:alpha");
  leastBusy.recordSlotUse("combo:q:beta");
  const endLarge = leastBusy.noteLargeStart("combo:q:alpha");
  const candidates = [
    { key: "combo:q:alpha", usable: true },
    { key: "combo:q:beta", usable: true },
  ];
  const small = leastBusy.rankStartCandidates(candidates, false);
  check("a small new conversation keeps the usual order", small[0] === 0, JSON.stringify(small));
  leastBusy.recordSlotUse("combo:q:beta");
  const large = leastBusy.rankStartCandidates(candidates, true);
  check(
    "a large new conversation goes to the account without a large one",
    large[0] === 1,
    JSON.stringify(large)
  );
  check(
    "an unusable account stays last for a large request too",
    leastBusy.rankStartCandidates(
      [
        { key: "combo:q:alpha", usable: true },
        { key: "combo:q:beta", usable: false },
      ],
      true
    )[0] === 0
  );
  endLarge();
  endLarge();
  check("a large request ends once", leastBusy.largeRunningCount("combo:q:alpha") === 0);
}

// 6. The mark of a refusal before any content.
{
  const realWarn = console.warn;
  console.warn = () => {};
  const realFetch = globalThis.fetch;
  // A refusal about the request carries a category; one with none means the model is switched
  // off on that account (check-kiro-model-unavailable.mts).
  const refusal = (category = "CYBER") => [
    frame("metadataEvent", {
      stopReason: "CONTENT_FILTERED",
      stopDetails: {
        refusal: {
          ...(category && { category }),
          explanation: "The selected model cannot continue this conversation.",
        },
      },
    }),
    frame("contextUsageEvent", { contextUsagePercentage: 1 }),
  ];
  const plain = (text: string) => [
    frame("assistantResponseEvent", { content: text }),
    frame("metadataEvent", { stopReason: "END_TURN" }),
    frame("contextUsageEvent", { contextUsagePercentage: 1 }),
  ];
  type Canned = Uint8Array[] | { status: number };
  // Kiro in place of fetch: the answers in turn for the chat calls, a profile for anything else.
  const withKiro = async <T,>(answers: Canned[], fn: () => Promise<T>) => {
    let n = 0;
    globalThis.fetch = (async (url: unknown) => {
      if (!String(url).includes("generateAssistantResponse")) {
        return new Response(JSON.stringify({ profiles: [] }), { status: 200 });
      }
      const a = answers[n++];
      if (!a) throw new Error(`no answer for chat call ${n}`);
      if (!Array.isArray(a)) return new Response("{}", { status: a.status });
      return upstream(a);
    }) as unknown as typeof fetch;
    try {
      return { value: await fn(), calls: n };
    } finally {
      globalThis.fetch = realFetch;
    }
  };
  const CREDENTIALS = {
    accessToken: "fake-kiro-access-token",
    connectionId: "fake-connection-1",
    providerSpecificData: {
      profileArn: "arn:aws:codewhisperer:us-east-1:000000000000:profile/FAKEPROFILE",
      authMethod: "builder-id",
    },
  };
  const kiroBody = (modelId: string, directive = false) => ({
    conversationState: {
      chatTriggerType: "MANUAL",
      conversationId: "c",
      currentMessage: {
        userInputMessage: {
          content: `${directive ? "<thinking_mode>enabled</thinking_mode><max_thinking_length>32000</max_thinking_length>\n\n" : ""}Why does the build fail?`,
          modelId,
          origin: "AI_EDITOR",
        },
      },
      history: [],
    },
  });
  const mark = async (modelId: string, answers: Canned[], directive = false) => {
    const { value, calls } = await withKiro(answers, async () => {
      const { response } = (await new KiroExecutor().execute({
        model: modelId,
        body: kiroBody(modelId, directive),
        stream: true,
        credentials: CREDENTIALS,
        log: null,
      } as never)) as { response: Response };
      const text = await response.text();
      return { header: response.headers.get(KIRO_REFUSED_BEFORE_CONTENT_HEADER), text };
    });
    return { ...value, calls };
  };
  const noFallback = await mark("claude-sonnet-5", [refusal()]);
  check(
    "a refusal before content on a model without a fallback is marked",
    noFallback.header === "1" &&
      noFallback.calls === 1 &&
      noFallback.text.includes("content_filter"),
    JSON.stringify({ header: noFallback.header, calls: noFallback.calls })
  );
  const bothRefuse = await mark("claude-opus-5.5", [refusal(), refusal()]);
  check(
    "a refusal before content that the fallback model refuses too is marked",
    bothRefuse.header === "1" && bothRefuse.calls === 2,
    JSON.stringify({ header: bothRefuse.header, calls: bothRefuse.calls })
  );
  const fallbackFails = await mark("claude-opus-5.5", [refusal(), { status: 429 }]);
  check(
    "a refusal before content whose fallback model cannot be asked is marked",
    fallbackFails.header === "1" && fallbackFails.calls === 2,
    JSON.stringify({ header: fallbackFails.header, calls: fallbackFails.calls })
  );
  const fallbackAnswers = await mark("claude-opus-5.5", [refusal(), plain("hello")]);
  check(
    "a refusal answered by the fallback model is not marked",
    fallbackAnswers.header === null && fallbackAnswers.text.includes("hello"),
    JSON.stringify({ header: fallbackAnswers.header, calls: fallbackAnswers.calls })
  );
  const normal = await mark("claude-sonnet-5", [plain("hello")]);
  check(
    "a normal answer is not marked",
    normal.header === null && normal.text.includes("hello"),
    JSON.stringify({ header: normal.header })
  );
  const afterThinking = await mark(
    "claude-sonnet-5",
    [
      [frame("reasoningContentEvent", { text: THINKING }), ...refusal("REASONING_EXTRACTION")],
      plain("hello"),
    ],
    true
  );
  check(
    "a REASONING_EXTRACTION refusal after thinking is not marked",
    afterThinking.header === null && afterThinking.calls === 2,
    JSON.stringify({ header: afterThinking.header, calls: afterThinking.calls })
  );

  // chatCore: a marked answer is not a success of the account.
  const { handleChatCore } = await import("../../open-sse/handlers/chatCore.ts");
  const quiet = { info() {}, warn() {}, debug() {}, error() {} };
  const throughChatCore = async (stream: boolean, answer: Uint8Array[]) => {
    let successes = 0;
    const { value } = await withKiro([answer], async () => {
      const result = (await handleChatCore({
        body: {
          model: "kiro/claude-sonnet-5",
          stream,
          messages: [{ role: "user", content: "Why does the build fail?" }],
        },
        modelInfo: { provider: "kiro", model: "claude-sonnet-5" },
        credentials: {
          ...CREDENTIALS,
          expiresAt: new Date(Date.now() + 3600_000).toISOString(),
        },
        log: quiet,
        onRequestSuccess: async () => void successes++,
      } as never)) as {
        success?: boolean;
        refusedBeforeContent?: boolean;
        response?: Response;
      };
      await result.response?.text().catch(() => "");
      return result;
    });
    return { success: value.success, refused: value.refusedBeforeContent, successes };
  };
  for (const stream of [false, true]) {
    const refused = await throughChatCore(stream, refusal());
    const answered = await throughChatCore(stream, plain("hello"));
    check(
      `chatCore (${stream ? "stream" : "non-stream"}): a refusal before content is not counted as a success of the account, its result says refusedBeforeContent`,
      refused.success === true && refused.successes === 0 && refused.refused === true,
      JSON.stringify(refused)
    );
    check(
      `chatCore (${stream ? "stream" : "non-stream"}): a normal answer is counted as a success`,
      answered.success === true && answered.successes === 1 && answered.refused === undefined,
      JSON.stringify(answered)
    );
  }
  console.warn = realWarn;
}

console.log = realLog;
console.log(failed ? `\n${failed} failed` : "\nall passed");
process.exit(failed ? 1 : 0);
