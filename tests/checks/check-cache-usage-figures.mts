// Cache figures in usage:
// - A cache read reported as 0 in one compatibility field and as a real count in another counts
//   the real count (usage accounting, the client's cache figures, the log meta).
// - A cache write reported as `prompt_tokens_details.cache_creation_input_tokens` (or in
//   input_tokens_details) counts as a cache write in accounting, extraction and the log meta.
//   Our own top-level field on an OpenAI-shaped chunk keeps its old handling.
// - The cache-usage log meta treats a key set to undefined/null as not reported.
// - Ollama's prompt_eval_cached_count becomes cached prompt tokens (capped at the prompt count).
// - The [USAGE] line stays green to its end, prints a reported 0 and says "unknown" otherwise.
// - The guard against impossible input counts keeps the provider's usage (cache figures too) when
//   the service fetched context itself: a URL document or image, an uploaded file, MCP servers,
//   a Gemini fileData URI. A bare `url` in a tool schema keeps the guard on.
// Run from the repository root:
//   DATA_DIR=$(mktemp -d) npx tsx --tsconfig tsconfig.json tests/checks/check-cache-usage-figures.mts
process.on("warning", () => {});

const acc = await import("../../src/lib/usage/tokenAccounting.ts");
const { readCacheFigures, claudeCacheFields } = await import("../../open-sse/utils/cacheReport.ts");
const { buildCacheUsageLogMeta } =
  await import("../../open-sse/handlers/chatCore/cacheUsageMeta.ts");
const { extractUsage, normalizeUsage, logUsage, COLORS, sanitizeProviderUsageForRequest } =
  await import("../../open-sse/utils/usageTracking.ts");
const { extractUsageFromResponse } = await import("../../open-sse/handlers/usageExtractor.ts");

let failed = 0;
const check = (name: string, ok: boolean, detail = "") => {
  if (!ok) failed++;
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`);
};
const j = (v: unknown) => JSON.stringify(v);

// ── Positive cache read wins over a compatibility 0 ──
{
  const u = { cache_read_input_tokens: 0, prompt_tokens_details: { cached_tokens: 3584 } };
  check(
    "accounting: a later positive read wins over a 0",
    acc.getPromptCacheReadTokens(u) === 3584
  );
  check("accounting OrNull: same", acc.getPromptCacheReadTokensOrNull(u) === 3584);
  check(
    "accounting: all zeros stay 0",
    acc.getPromptCacheReadTokens({
      cached_tokens: 0,
      prompt_tokens_details: { cached_tokens: 0 },
    }) === 0
  );
  check(
    "accounting: nothing reported is null",
    acc.getPromptCacheReadTokensOrNull({ prompt_tokens: 9 }) === null
  );
  check(
    "accounting: the first positive keeps its precedence",
    acc.getPromptCacheReadTokens({ cache_read_input_tokens: 7, cached_tokens: 9 }) === 7
  );
  check(
    "accounting: a string count is read",
    acc.getPromptCacheReadTokens({ cached_tokens: 0, cache_read_input_tokens: "12" }) === 12
  );
  const f = readCacheFigures({
    prompt_tokens_details: { cached_tokens: 0 },
    cache_read_input_tokens: 50,
  });
  check("client figures: positive read wins", f.read === 50, j(f));
  check(
    "client figures: a reported 0 stays 0",
    readCacheFigures({ prompt_tokens_details: { cached_tokens: 0 } }).read === 0
  );
  check(
    "client figures: nothing reported stays null",
    readCacheFigures({ prompt_tokens: 3 }).read === null
  );
  const m = buildCacheUsageLogMeta({
    cache_read_input_tokens: 0,
    prompt_tokens_details: { cached_tokens: 40 },
  });
  check("log meta: positive read wins", m?.cacheReadTokens === 40, j(m));
}

// ── Nested cache_creation_input_tokens ──
const promptShape = {
  prompt_tokens: 5000,
  completion_tokens: 100,
  prompt_tokens_details: { cached_tokens: 0, cache_creation_input_tokens: 1911 },
};
const responsesShape = {
  input_tokens: 5000,
  output_tokens: 100,
  input_tokens_details: { cached_tokens: 0, cache_creation_input_tokens: 1911 },
};
{
  check("accounting: nested write alias", acc.getPromptCacheCreationTokens(promptShape) === 1911);
  check(
    "accounting: nested write alias (input details)",
    acc.getPromptCacheCreationTokens(responsesShape) === 1911
  );
  check(
    "accounting OrNull: nested write alias",
    acc.getPromptCacheCreationTokensOrNull(promptShape) === 1911
  );
  check(
    "accounting: cache_creation_tokens keeps precedence",
    acc.getPromptCacheCreationTokens({
      prompt_tokens_details: { cache_creation_tokens: 7, cache_creation_input_tokens: 1911 },
    }) === 7
  );
  check("client figures: nested write alias", readCacheFigures(promptShape).creation === 1911);
  check(
    "client Claude fields: nested write alias",
    claudeCacheFields(responsesShape).cache_creation_input_tokens === 1911
  );
  check(
    "log meta: nested write alias",
    buildCacheUsageLogMeta(promptShape)?.cacheCreationTokens === 1911
  );
  const body = extractUsageFromResponse({ usage: promptShape }, "openai-compatible-x");
  check(
    "non-stream extract: Chat body keeps the nested write",
    body?.cache_creation_input_tokens === 1911,
    j(body)
  );
  const rbody = extractUsageFromResponse({ usage: responsesShape }, "openai-compatible-x");
  check(
    "non-stream extract: Responses body keeps the nested write",
    rbody?.cache_creation_input_tokens === 1911,
    j(rbody)
  );
  const plain = extractUsageFromResponse(
    { usage: { prompt_tokens: 5, completion_tokens: 1 } },
    "x"
  );
  check(
    "non-stream extract: no write key when none reported",
    plain && !("cache_creation_input_tokens" in plain),
    j(plain)
  );
  const ours = extractUsageFromResponse(
    { usage: { prompt_tokens: 5, completion_tokens: 1, cache_creation_input_tokens: 900 } },
    "x"
  );
  check(
    "non-stream extract: top-level field on a Chat body unchanged (not read)",
    ours?.cache_creation_input_tokens === undefined,
    j(ours)
  );
  const chunk = extractUsage({ usage: promptShape });
  check(
    "stream extract: Chat chunk keeps the nested write",
    chunk?.cache_creation_input_tokens === 1911,
    j(chunk)
  );
  const ourChunk = extractUsage({
    usage: { prompt_tokens: 5, completion_tokens: 1, cache_creation_input_tokens: 900 },
  });
  check(
    "stream extract: top-level field on a Chat chunk unchanged (not read)",
    ourChunk?.cache_creation_input_tokens === undefined,
    j(ourChunk)
  );
  const done = extractUsage({ type: "response.completed", response: { usage: responsesShape } });
  check(
    "stream extract: Responses completed keeps the nested write",
    done?.cache_creation_input_tokens === 1911,
    j(done)
  );
  check(
    "normalizeUsage keeps the nested write",
    normalizeUsage(promptShape)?.cache_creation_input_tokens === 1911
  );
  check(
    "normalizeUsage: top-level write wins",
    normalizeUsage({ ...promptShape, cache_creation_input_tokens: 5 })
      ?.cache_creation_input_tokens === 5
  );
  check(
    "nested alias ignores bad values",
    acc.getPromptCacheCreationTokensOrNull({
      prompt_tokens_details: { cache_creation_input_tokens: null },
    }) === null &&
      readCacheFigures({ prompt_tokens_details: { cache_creation_input_tokens: -3 } }).creation ===
        null &&
      normalizeUsage({
        prompt_tokens: 1,
        prompt_tokens_details: { cache_creation_input_tokens: "x" },
      })?.cache_creation_input_tokens === undefined
  );
}

// ── Log meta: undefined keys are not reported ──
{
  check(
    "log meta: keys set to undefined are not reported",
    buildCacheUsageLogMeta({
      prompt_tokens: 4,
      cache_read_input_tokens: undefined,
      cache_creation_input_tokens: undefined,
    }) === null
  );
  check(
    "log meta: nested keys set to undefined/null are not reported",
    buildCacheUsageLogMeta({
      prompt_tokens: 4,
      prompt_tokens_details: { cached_tokens: undefined, cache_creation_tokens: null },
    }) === null
  );
  const zero = buildCacheUsageLogMeta({ prompt_tokens: 4, cache_read_input_tokens: 0 });
  check(
    "log meta: a reported 0 is still reported",
    zero?.cacheReadTokens === 0 && zero?.cacheCreationTokens === 0,
    j(zero)
  );
  check("log meta: no usage is null", buildCacheUsageLogMeta(null) === null);
}

// ── Ollama prompt_eval_cached_count ──
{
  const u = extractUsage({
    model: "gemma",
    done: true,
    prompt_eval_count: 11,
    prompt_eval_cached_count: 8,
    eval_count: 18,
  });
  check(
    "ollama: cached count read",
    u?.cached_tokens === 8 && u?.prompt_tokens === 11 && u?.total_tokens === 29,
    j(u)
  );
  check("ollama: accounting sees it", acc.getPromptCacheReadTokens(u) === 8);
  const none = extractUsage({ model: "llama", done: true, prompt_eval_count: 26, eval_count: 2 });
  check("ollama: no cached count stays unset", none?.cached_tokens === undefined, j(none));
  const over = extractUsage({
    done: true,
    prompt_eval_count: 5,
    prompt_eval_cached_count: 50,
    eval_count: 1,
  });
  check("ollama: cached count capped at the prompt", over?.cached_tokens === 5, j(over));
  const bad = extractUsage({
    done: true,
    prompt_eval_count: 5,
    prompt_eval_cached_count: -1,
    eval_count: 1,
  });
  check("ollama: a negative cached count is ignored", bad?.cached_tokens === undefined, j(bad));
  const zero = extractUsage({
    done: true,
    prompt_eval_count: 5,
    prompt_eval_cached_count: 0,
    eval_count: 1,
  });
  check("ollama: a reported 0 is kept", zero?.cached_tokens === 0, j(zero));
}

// ── [USAGE] line ──
{
  const lines: string[] = [];
  const orig = console.log;
  console.log = (...a: unknown[]) => void lines.push(a.map(String).join(" "));
  logUsage(
    "p",
    { prompt_tokens: 10, completion_tokens: 2, estimated: true, cache_read_input_tokens: 0 },
    "m",
    "conn-123456789"
  );
  logUsage(
    "p",
    {
      prompt_tokens: 10,
      completion_tokens: 2,
      reasoning_tokens: 3,
      prompt_tokens_details: { cached_tokens: 4, cache_creation_tokens: 6 },
    },
    "m",
    null
  );
  console.log = orig;
  const [a, b] = lines;
  const resets = (s: string) => s.split(COLORS.reset).length - 1;
  check(
    "log: one reset, at the end",
    resets(a) === 1 && a.endsWith(COLORS.reset) && resets(b) === 1 && b.endsWith(COLORS.reset),
    j([a, b])
  );
  check("log: green again after (estimated)", a.includes(`(estimated)${COLORS.green}`));
  check("log: a reported 0 read is printed", a.includes("cache_read=0"));
  check("log: an unreported write says unknown", a.includes("cache_create=unknown"));
  check(
    "log: reported figures and reasoning inside the green part",
    /cache_read=4 \| cache_create=6 \| reasoning=3\x1b\[0m$/.test(b),
    j(b)
  );
}

// ── Usage guard: context the service fetched itself keeps the provider's counts ──
{
  const real = () => ({ input_tokens: 40000, cache_read_input_tokens: 5000, output_tokens: 20 });
  const kept = (name: string, body: unknown, format = "claude") => {
    const usage = real();
    const out = sanitizeProviderUsageForRequest(usage, body, format) as Record<string, unknown>;
    check(
      `guard: ${name} keeps the usage`,
      out.input_tokens === 40000 && out.cache_read_input_tokens === 5000 && !out.estimated,
      j(out)
    );
  };
  const user = (content: unknown) => ({
    model: "claude-sonnet-4-5",
    max_tokens: 64,
    messages: [{ role: "user", content }],
  });
  kept(
    "a URL document",
    user([
      { type: "document", source: { type: "url", url: "https://example.com/a.pdf" } },
      { type: "text", text: "Summarise it." },
    ])
  );
  kept(
    "a URL image",
    user([
      { type: "image", source: { type: "url", url: "https://example.com/a.png" } },
      { type: "text", text: "What is this?" },
    ])
  );
  kept(
    "an uploaded file source",
    user([{ type: "document", source: { type: "file", file_id: "file_1" } }])
  );
  kept("mcp_servers", {
    ...user("Hi"),
    mcp_servers: [{ type: "url", url: "https://mcp.example.com/sse", name: "x" }],
  });
  kept(
    "a Gemini fileData URI",
    {
      contents: [
        {
          role: "user",
          parts: [{ fileData: { mimeType: "video/mp4", fileUri: "gs://b/v.mp4" } }],
        },
      ],
    },
    "gemini"
  );
  // The guard stays on for a small body whose tool schema has a url parameter, a base64 image
  // and an empty mcp_servers.
  const estimated = (name: string, body: unknown) => {
    const out = sanitizeProviderUsageForRequest(real(), body, "claude") as Record<string, unknown>;
    check(
      `guard: ${name} is still estimated`,
      out.estimated === true && out.cache_read_input_tokens === undefined,
      j(out)
    );
  };
  estimated("a tool schema with a url parameter", {
    ...user("Fetch it."),
    tools: [
      {
        name: "fetch",
        input_schema: { type: "object", properties: { url: { type: "string" } } },
      },
    ],
  });
  estimated(
    "a base64 image",
    user([{ type: "image", source: { type: "base64", media_type: "image/png", data: "iVBOR" } }])
  );
  estimated("an empty mcp_servers", { ...user("Hi"), mcp_servers: [] });
}

console.log(failed === 0 ? "PASS  check-cache-usage-figures" : `FAIL  ${failed} case(s)`);
process.exit(failed === 0 ? 0 : 1);
