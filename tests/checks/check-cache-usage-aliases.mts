// Cache figures in usage, for the spellings and providers that lost them:
// - `cache_write_tokens` (OpenRouter-style gateways; top level or in the token details) counts as a
//   cache write in the usage extractor, the [USAGE] log meta, the cache figures and token
//   accounting; a usage without it still reports no write (N/A, not 0).
// - Bedrock Converse: cacheReadInputTokens / cacheWriteInputTokens are read, prompt_tokens is the
//   whole prompt (uncached + read + written), streamed and not.
// - Command Code: inputTokens is already the whole prompt (cached reads are not added again), and
//   inputTokenDetails.cacheWriteTokens is reported as a cache write.
// - Antigravity: cachedContentTokenCount shows up as prompt_tokens_details.cached_tokens.
// Run from the repository root:
//   DATA_DIR=$(mktemp -d) npx tsx --tsconfig tsconfig.json tests/checks/check-cache-usage-aliases.mts
process.on("warning", () => {});
for (const level of ["log", "info", "debug", "warn"] as const) console[level] = () => {};

const { extractUsageFromResponse } = await import("../../open-sse/handlers/usageExtractor.ts");
const { buildCacheUsageLogMeta } =
  await import("../../open-sse/handlers/chatCore/cacheUsageMeta.ts");
const report = await import("../../open-sse/utils/cacheReport.ts");
const accounting = await import("../../src/lib/usage/tokenAccounting.ts");
const { BedrockExecutor } = await import("../../open-sse/executors/bedrock.ts");
const { CommandCodeExecutor } = await import("../../open-sse/executors/commandCode.ts");
const { processAntigravitySSEPayload } =
  await import("../../open-sse/executors/antigravity/sseCollect.ts");

let failed = 0;
const check = (name: string, ok: boolean, detail = "") => {
  if (!ok) failed++;
  process.stdout.write(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}\n`);
};
type Rec = Record<string, any>;

// ── cache_write_tokens alias ──
{
  const nested = {
    prompt_tokens: 1000,
    completion_tokens: 5,
    prompt_tokens_details: { cached_tokens: 600, cache_write_tokens: 300 },
  };
  const top = { prompt_tokens: 1000, completion_tokens: 5, cache_write_tokens: 250 };
  const none = {
    prompt_tokens: 10,
    completion_tokens: 5,
    prompt_tokens_details: { cached_tokens: 0 },
  };
  const ex = (u: Rec) => extractUsageFromResponse({ usage: u }, "openrouter") as Rec;
  check(
    "extractor: nested cache_write_tokens is a cache write",
    ex(nested).cache_creation_input_tokens === 300
  );
  check(
    "extractor: top-level cache_write_tokens is a cache write",
    ex(top).cache_creation_input_tokens === 250
  );
  check(
    "extractor: no write reported keeps the key away",
    !("cache_creation_input_tokens" in ex(none))
  );
  check(
    "extractor: Responses usage with input_tokens_details.cache_write_tokens",
    (
      extractUsageFromResponse(
        {
          object: "response",
          usage: {
            input_tokens: 50,
            output_tokens: 2,
            input_tokens_details: { cache_write_tokens: 40 },
          },
        },
        "openai"
      ) as Rec
    ).cache_creation_input_tokens === 40
  );
  check("log meta: nested alias", buildCacheUsageLogMeta(nested)?.cacheCreationTokens === 300);
  check("log meta: top-level alias", buildCacheUsageLogMeta(top)?.cacheCreationTokens === 250);
  check(
    "log meta: nothing reported is null",
    buildCacheUsageLogMeta({ prompt_tokens: 3 }) === null
  );
  check("cache figures: nested alias", report.readCacheFigures(nested).creation === 300);
  check("cache figures: top-level alias", report.readCacheFigures(top).creation === 250);
  check(
    "cache figures: a 0 in the old field does not hide the alias",
    report.readCacheFigures({
      prompt_tokens_details: { cache_creation_tokens: 0, cache_write_tokens: 70 },
    }).creation === 70
  );
  check("accounting: nested alias", accounting.getPromptCacheCreationTokens(nested) === 300);
  check("accounting: top-level alias", accounting.getPromptCacheCreationTokensOrNull(top) === 250);
  check(
    "accounting: nothing reported stays null",
    accounting.getPromptCacheCreationTokensOrNull(none) === null
  );
}

// ── Bedrock Converse ──
{
  let next: unknown = null;
  const executor = new BedrockExecutor((() => ({ send: async () => next })) as never);
  const creds = { apiKey: "bedrock-test-key", providerSpecificData: { region: "us-east-1" } };
  const body = { messages: [{ role: "user", content: "hi" }] };
  const converse = (usage: Rec) => ({
    output: { message: { role: "assistant", content: [{ text: "ok" }] } },
    stopReason: "end_turn",
    usage,
  });
  next = converse({
    inputTokens: 20,
    outputTokens: 4,
    cacheReadInputTokens: 900,
    cacheWriteInputTokens: 80,
    totalTokens: 1004,
  });
  const r = await executor.execute({
    model: "anthropic.claude-sonnet-4",
    body,
    stream: false,
    credentials: creds,
  } as never);
  const u = ((await r.response.json()) as Rec).usage;
  check(
    "Bedrock: prompt_tokens is uncached + read + written",
    u.prompt_tokens === 1000,
    JSON.stringify(u)
  );
  check(
    "Bedrock: cached and written parts in the details",
    u.prompt_tokens_details?.cached_tokens === 900 &&
      u.prompt_tokens_details?.cache_creation_input_tokens === 80
  );
  const exb = extractUsageFromResponse({ usage: u }, "bedrock") as Rec;
  check(
    "Bedrock: the extractor sees read 900 and write 80",
    exb.cached_tokens === 900 && exb.cache_creation_input_tokens === 80
  );

  next = converse({ inputTokens: 20, outputTokens: 4 });
  const plain = (
    (await (
      await executor.execute({
        model: "amazon.nova-pro",
        body,
        stream: false,
        credentials: creds,
      } as never)
    ).response.json()) as Rec
  ).usage;
  check(
    "Bedrock: without caching the usage is as before",
    plain.prompt_tokens === 20 && plain.total_tokens === 24 && !("prompt_tokens_details" in plain)
  );

  async function* events() {
    yield { contentBlockDelta: { contentBlockIndex: 0, delta: { text: "ok" } } };
    yield { messageStop: { stopReason: "end_turn" } };
    yield { metadata: { usage: { inputTokens: 5, outputTokens: 2, cacheReadInputTokens: 300 } } };
  }
  next = { stream: events() };
  const s = await executor.execute({
    model: "anthropic.claude-sonnet-4",
    body,
    stream: true,
    credentials: creds,
  } as never);
  const text = await s.response.text();
  const usageLine =
    text
      .split("\n")
      .filter((l) => l.startsWith("data: {") && l.includes('"usage"'))
      .pop() ?? "";
  const su = (JSON.parse(usageLine.slice(6)) as Rec).usage;
  check(
    "Bedrock stream: prompt_tokens includes the read",
    su?.prompt_tokens === 305 && su?.prompt_tokens_details?.cached_tokens === 300,
    JSON.stringify(su)
  );
}

// ── Command Code ──
{
  let totalUsage: Rec = {};
  // The provider endpoint answers 403 (a plan without it), so the executor goes on to the CLI
  // endpoint (/alpha/generate), whose usage these cases are about.
  globalThis.fetch = (async (url: string) =>
    !String(url).endsWith("/alpha/generate")
      ? new Response("no plan", { status: 403 })
      : new Response(
          [
            `data: ${JSON.stringify({ type: "text-delta", text: "ok" })}`,
            `data: ${JSON.stringify({ type: "finish", finishReason: "stop", totalUsage })}`,
            "",
          ].join("\n"),
          { status: 200, headers: { "Content-Type": "text/event-stream" } }
        )) as typeof fetch;
  const executor = new CommandCodeExecutor();
  const run = async (u: Rec) => {
    totalUsage = u;
    const r = await executor.execute({
      model: "deepseek/deepseek-v4-pro",
      body: { messages: [{ role: "user", content: "hi" }] },
      stream: false,
      credentials: { apiKey: "cc-test-key", connectionId: "c1" },
    } as never);
    return ((await r.response.json()) as Rec).usage as Rec;
  };
  const a = await run({
    inputTokens: 1000,
    outputTokens: 10,
    inputTokenDetails: { cacheReadTokens: 800, cacheWriteTokens: 150 },
  });
  check(
    "Command Code: inputTokens is the prompt, reads are not added again",
    a.prompt_tokens === 1000 && a.total_tokens === 1010,
    JSON.stringify(a)
  );
  check(
    "Command Code: read and write in the details",
    a.prompt_tokens_details?.cached_tokens === 800 &&
      a.prompt_tokens_details?.cache_creation_tokens === 150 &&
      a.cache_creation_input_tokens === 150,
    JSON.stringify(a)
  );
  const exc = extractUsageFromResponse({ usage: a }, "command-code") as Rec;
  check(
    "Command Code: the extractor sees the write",
    exc.cache_creation_input_tokens === 150 && exc.cached_tokens === 800
  );
  const b = await run({
    outputTokens: 3,
    inputTokenDetails: { noCacheTokens: 40, cacheReadTokens: 60, cacheWriteTokens: 0 },
  });
  check(
    "Command Code: without inputTokens the parts are summed",
    b.prompt_tokens === 100 &&
      b.prompt_tokens_details?.cached_tokens === 60 &&
      !("cache_creation_tokens" in (b.prompt_tokens_details ?? {})) &&
      !("cache_creation_input_tokens" in b)
  );
  const c = await run({ inputTokens: 12, outputTokens: 3 });
  check(
    "Command Code: no cache parts, no cache figure",
    c.prompt_tokens === 12 &&
      (c.prompt_tokens_details?.cached_tokens ?? 0) === 0 &&
      !("cache_creation_tokens" in (c.prompt_tokens_details ?? {})) &&
      !("cache_read_input_tokens" in c) &&
      !("cache_creation_input_tokens" in c),
    JSON.stringify(c)
  );
  const d = await run({
    inputTokens: 10,
    outputTokens: 1,
    inputTokenDetails: { cacheReadTokens: 30 },
  });
  check("Command Code: a smaller inputTokens never hides the cached part", d.prompt_tokens === 30);
}

// ── Antigravity ──
{
  const collected = {
    textContent: "",
    finishReason: "stop",
    toolCalls: [],
    usage: null,
    remainingCredits: null,
  } as Rec;
  processAntigravitySSEPayload(
    JSON.stringify({
      response: {
        candidates: [],
        usageMetadata: {
          promptTokenCount: 500,
          candidatesTokenCount: 7,
          totalTokenCount: 507,
          cachedContentTokenCount: 420,
        },
      },
    }),
    collected as never
  );
  check(
    "Antigravity: cached content shows as cached_tokens",
    collected.usage?.prompt_tokens_details?.cached_tokens === 420 &&
      collected.usage?.prompt_tokens === 500,
    JSON.stringify(collected.usage)
  );
  const plain = {
    textContent: "",
    finishReason: "stop",
    toolCalls: [],
    usage: null,
    remainingCredits: null,
  } as Rec;
  processAntigravitySSEPayload(
    JSON.stringify({
      response: {
        candidates: [],
        usageMetadata: {
          promptTokenCount: 5,
          candidatesTokenCount: 1,
          totalTokenCount: 6,
          cachedContentTokenCount: 0,
        },
      },
    }),
    plain as never
  );
  check(
    "Antigravity: no cache, no details",
    !!plain.usage && !("prompt_tokens_details" in plain.usage)
  );
}

process.stdout.write(failed ? `\n${failed} check(s) FAILED\n` : "\nAll checks passed\n");
process.exit(failed ? 1 : 0);
