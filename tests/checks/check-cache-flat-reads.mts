// Cache reads in every usage spelling reach accounting, the cost and the client:
// - normalizeUsage keeps a nested cache read (prompt_tokens_details / input_tokens_details) and
//   DeepSeek's prompt_cache_hit_tokens, so the cost prices it at the cached rate.
// - The cost of a usage object that was never flattened (a stored answer's own usage) prices
//   nested and DeepSeek cache reads at the cached rate too.
// - A non-streamed Gemini answer's cachedContentTokenCount becomes cached_tokens (only a count
//   that fits in the prompt count).
// - Flat cache reads (DeepSeek prompt_cache_hit_tokens, MiniMax cache_read_input_tokens) count in
//   extraction, streamed and not, and an OpenAI client sees them as
//   prompt_tokens_details.cached_tokens, streamed and not; Responses clients see the DeepSeek
//   figure in input_tokens_details.
// Run from the repository root:
//   DATA_DIR=$(mktemp -d) npx tsx --tsconfig tsconfig.json tests/checks/check-cache-flat-reads.mts
process.on("warning", () => {});
for (const k of ["log", "info", "warn", "debug", "error"] as const) console[k] = () => {};

const { normalizeUsage, extractUsage, filterUsageForFormat } =
  await import("../../open-sse/utils/usageTracking.ts");
const { extractUsageFromResponse } = await import("../../open-sse/handlers/usageExtractor.ts");
const { computeCostFromPricing } = await import("../../src/lib/usage/costCalculator.ts");
const { sanitizeOpenAIResponse, sanitizeStreamingChunk, sanitizeResponsesApiResponse } =
  await import("../../open-sse/handlers/responseSanitizer.ts");
const { FORMATS } = await import("../../open-sse/translator/formats.ts");

let failed = 0;
const check = (name: string, ok: boolean, detail = "") => {
  if (!ok) failed++;
  process.stdout.write(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}\n`);
};
const j = (v: unknown) => JSON.stringify(v);
const near = (a: number, b: number) => Math.abs(a - b) < 1e-9;

// Synthetic prices: $10/M input, $1/M cache read, $50/M output.
const PRICING = { input: 10, cached: 1, output: 50 };
// 100,000 prompt tokens of which 99,000 cached, 1,000 output: 1,000*10 + 99,000*1 + 1,000*50 per M.
const EXPECTED = (1_000 * 10 + 99_000 * 1 + 1_000 * 50) / 1_000_000;
const cost = (u: unknown) =>
  computeCostFromPricing(PRICING, u as Record<string, number | undefined>);

// ── normalizeUsage ──
{
  const nested = normalizeUsage({
    prompt_tokens: 100_000,
    completion_tokens: 1_000,
    prompt_tokens_details: { cached_tokens: 99_000 },
  });
  check("normalize: nested Chat cache read kept", nested?.cached_tokens === 99_000, j(nested));
  check(
    "normalize: and priced at the cached rate",
    near(cost(nested), EXPECTED),
    String(cost(nested))
  );
  const responses = normalizeUsage({
    input_tokens: 100_000,
    output_tokens: 1_000,
    input_tokens_details: { cached_tokens: 99_000 },
  });
  check("normalize: nested Responses cache read kept", responses?.cached_tokens === 99_000);
  const deepseek = normalizeUsage({
    prompt_tokens: 100_000,
    completion_tokens: 1_000,
    prompt_cache_hit_tokens: 99_000,
  });
  check("normalize: DeepSeek hits kept", deepseek?.cached_tokens === 99_000);
  const flatWins = normalizeUsage({
    cached_tokens: 5,
    prompt_tokens_details: { cached_tokens: 7 },
  });
  check("normalize: a flat cached_tokens still wins", flatWins?.cached_tokens === 5);
  const claude = normalizeUsage({ cache_read_input_tokens: 9, prompt_cache_hit_tokens: 4 });
  check(
    "normalize: DeepSeek field not added next to an Anthropic read",
    claude?.cache_read_input_tokens === 9 && claude?.cached_tokens === undefined,
    j(claude)
  );
  const junk = normalizeUsage({
    prompt_tokens: 10,
    prompt_tokens_details: { cached_tokens: "x" },
  });
  check("normalize: a non-number nested read is dropped", junk?.cached_tokens === undefined);
  check(
    "normalize: details that are not an object are ignored",
    normalizeUsage({ prompt_tokens: 3, prompt_tokens_details: 5 })?.cached_tokens === undefined
  );
}

// ── Cost of raw usage ──
{
  check(
    "cost: raw Chat usage with nested read",
    near(
      cost({
        prompt_tokens: 100_000,
        completion_tokens: 1_000,
        prompt_tokens_details: { cached_tokens: 99_000 },
      }),
      EXPECTED
    )
  );
  check(
    "cost: raw Responses usage with nested read",
    near(
      cost({
        input_tokens: 100_000,
        output_tokens: 1_000,
        input_tokens_details: { cached_tokens: 99_000 },
      }),
      EXPECTED
    )
  );
  check(
    "cost: raw DeepSeek usage",
    near(
      cost({ prompt_tokens: 100_000, completion_tokens: 1_000, prompt_cache_hit_tokens: 99_000 }),
      EXPECTED
    )
  );
  const none = cost({ prompt_tokens: 100_000, completion_tokens: 1_000 });
  check("cost: no cache figure prices all input", near(none, (100_000 * 10 + 1_000 * 50) / 1e6));
  check(
    "cost: a flat 0 is a reported 0",
    near(
      cost({
        prompt_tokens: 100_000,
        completion_tokens: 1_000,
        cached_tokens: 0,
        prompt_tokens_details: { cached_tokens: 99_000 },
      }),
      none
    )
  );
  check(
    "cost: a negative nested figure is ignored",
    near(
      cost({
        prompt_tokens: 100_000,
        completion_tokens: 1_000,
        prompt_tokens_details: { cached_tokens: -5 },
      }),
      none
    )
  );
}

// ── Gemini non-streamed ──
{
  const g = (meta: Record<string, unknown>) =>
    extractUsageFromResponse({ usageMetadata: meta }, "gemini") as Record<string, unknown>;
  const hit = g({ promptTokenCount: 1000, candidatesTokenCount: 20, cachedContentTokenCount: 800 });
  check("gemini: cache read surfaced", hit.cached_tokens === 800, j(hit));
  const zero = g({ promptTokenCount: 1000, candidatesTokenCount: 20, cachedContentTokenCount: 0 });
  check("gemini: a reported 0 is kept", zero.cached_tokens === 0);
  const missing = g({ promptTokenCount: 1000, candidatesTokenCount: 20 });
  check("gemini: not reported stays absent", !("cached_tokens" in missing));
  const tooBig = g({
    promptTokenCount: 10,
    candidatesTokenCount: 20,
    cachedContentTokenCount: 800,
  });
  check("gemini: larger than the prompt is dropped", !("cached_tokens" in tooBig));
  const str = g({ promptTokenCount: 1000, cachedContentTokenCount: "800" });
  check("gemini: a string is dropped", !("cached_tokens" in str));
  const nan = g({ promptTokenCount: 1000, cachedContentTokenCount: Number.NaN });
  check("gemini: NaN is dropped", !("cached_tokens" in nan));
  check(
    "gemini: streamed and non-streamed agree",
    extractUsage({ usageMetadata: { promptTokenCount: 1000, cachedContentTokenCount: 800 } })
      ?.cached_tokens === 800
  );
}

// ── Flat reads in extraction ──
{
  const minimax = { prompt_tokens: 500, completion_tokens: 5, cache_read_input_tokens: 400 };
  check(
    "extract (non-streamed): MiniMax flat cache_read_input_tokens",
    (extractUsageFromResponse({ usage: minimax }, "minimax") as Record<string, unknown>)
      .cached_tokens === 400
  );
  check(
    "extract (streamed): MiniMax flat read",
    extractUsage({ usage: minimax })?.cached_tokens === 400
  );
  const ds = {
    prompt_tokens: 500,
    completion_tokens: 5,
    prompt_cache_hit_tokens: 300,
    prompt_cache_miss_tokens: 200,
  };
  check(
    "extract (non-streamed): DeepSeek hits",
    (extractUsageFromResponse({ usage: ds }, "deepseek") as Record<string, unknown>)
      .cached_tokens === 300
  );
  check("extract (streamed): DeepSeek hits", extractUsage({ usage: ds })?.cached_tokens === 300);
  const zeroThenReal = {
    prompt_tokens: 500,
    prompt_tokens_details: { cached_tokens: 0 },
    prompt_cache_hit_tokens: 300,
  };
  check(
    "extract: a 0 in the nested field does not hide the flat count",
    extractUsage({ usage: zeroThenReal })?.cached_tokens === 300
  );
  const none = extractUsageFromResponse(
    { usage: { prompt_tokens: 5, completion_tokens: 1 } },
    "openai"
  ) as Record<string, unknown>;
  check("extract: nothing reported stays undefined", none.cached_tokens === undefined);
}

// ── What the client sees ──
{
  const body = (usage: Record<string, unknown>) => ({
    id: "x",
    object: "chat.completion",
    choices: [{ index: 0, message: { role: "assistant", content: "hi" }, finish_reason: "stop" }],
    usage,
  });
  const ds = sanitizeOpenAIResponse(
    body({ prompt_tokens: 500, completion_tokens: 5, prompt_cache_hit_tokens: 300 })
  ) as any;
  check(
    "client (non-streamed): DeepSeek hits as cached_tokens",
    ds.usage?.prompt_tokens_details?.cached_tokens === 300,
    j(ds.usage)
  );
  check(
    "client: the flat field itself is still not passed",
    ds.usage?.prompt_cache_hit_tokens === undefined
  );
  const mm = sanitizeOpenAIResponse(
    body({ prompt_tokens: 500, completion_tokens: 5, cache_read_input_tokens: 400 })
  ) as any;
  check(
    "client (non-streamed): MiniMax read as cached_tokens",
    mm.usage?.prompt_tokens_details?.cached_tokens === 400
  );
  const own = sanitizeOpenAIResponse(
    body({
      prompt_tokens: 500,
      prompt_tokens_details: { cached_tokens: 10, audio_tokens: 1 },
      prompt_cache_hit_tokens: 300,
    })
  ) as any;
  check(
    "client: an existing nested figure is kept as is",
    own.usage.prompt_tokens_details.cached_tokens === 10 &&
      own.usage.prompt_tokens_details.audio_tokens === 1
  );
  const big = sanitizeOpenAIResponse(
    body({ prompt_tokens: 50, cache_read_input_tokens: 400 })
  ) as any;
  check(
    "client: a read larger than the prompt is not shown",
    big.usage.prompt_tokens_details === undefined,
    j(big.usage)
  );
  const zero = sanitizeOpenAIResponse(
    body({ prompt_tokens: 50, prompt_cache_hit_tokens: 0 })
  ) as any;
  check("client: a 0 adds nothing", zero.usage.prompt_tokens_details === undefined);
  const mixed = sanitizeOpenAIResponse(
    body({
      prompt_tokens: 500,
      prompt_tokens_details: { audio_tokens: 2 },
      prompt_cache_hit_tokens: 300,
    })
  ) as any;
  check(
    "client: other nested fields stay next to the added read",
    mixed.usage.prompt_tokens_details.audio_tokens === 2 &&
      mixed.usage.prompt_tokens_details.cached_tokens === 300
  );
  const chunk = sanitizeStreamingChunk({
    id: "c",
    object: "chat.completion.chunk",
    choices: [],
    usage: { prompt_tokens: 500, completion_tokens: 5, prompt_cache_hit_tokens: 300 },
  }) as any;
  check(
    "client (streamed): DeepSeek hits as cached_tokens",
    chunk.usage?.prompt_tokens_details?.cached_tokens === 300,
    j(chunk.usage)
  );
  const filtered = filterUsageForFormat(
    { prompt_tokens: 500, completion_tokens: 5, prompt_cache_hit_tokens: 300 },
    FORMATS.OPENAI
  ) as any;
  check(
    "client (translated): DeepSeek hits in prompt_tokens_details",
    filtered?.prompt_tokens_details?.cached_tokens === 300,
    j(filtered)
  );
  const resp = sanitizeResponsesApiResponse({
    object: "response",
    output: [],
    usage: { input_tokens: 500, output_tokens: 5, prompt_cache_hit_tokens: 300 },
  }) as any;
  check(
    "client (Responses): DeepSeek hits in input_tokens_details",
    resp.usage?.input_tokens_details?.cached_tokens === 300,
    j(resp.usage)
  );
}

if (failed === 0) process.stdout.write("PASS  all flat cache read checks\n");
process.exit(failed ? 1 : 0);
