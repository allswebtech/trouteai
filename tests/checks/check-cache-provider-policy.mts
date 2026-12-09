// Prompt-cache policy per provider:
// - Mistral counts as a prefix-caching provider (cache-aware compression, a stable
//   prompt_cache_key on Chat Completions bodies) but its requests never carry cache_control.
// - OpenRouter `anthropic/*` models keep a Claude Code client's cache_control breakpoints and
//   count as caching; every other OpenRouter family stays stripped. Without a model, nothing
//   changes. A connection override still wins.
// Run from the repository root:
//   DATA_DIR=$(mktemp -d) npx tsx --tsconfig tsconfig.json tests/checks/check-cache-provider-policy.mts
process.on("warning", () => {});

const policy = await import("../../open-sse/utils/cacheControlPolicy.ts");
const { prepareUpstreamBody } = await import("../../open-sse/handlers/chatCore/upstreamBody.ts");

let failed = 0;
const check = (name: string, ok: boolean, detail = "") => {
  if (!ok) failed++;
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`);
};

// ── Mistral ──
check("mistral supports caching", policy.providerSupportsCaching("mistral", "openai") === true);
check("Mistral (any case) supports caching", policy.providerSupportsCaching("Mistral") === true);
check(
  "mistral never takes OpenAI-format cache_control",
  policy.providerHonorsOpenAIFormatCacheControl("mistral", null, "mistral-large-latest") === false
);
const messages = [
  { role: "system", content: "You are a helpful assistant with a long fixed system prompt." },
  { role: "user", content: "hello" },
];
const sent = await prepareUpstreamBody({
  translatedBody: { model: "mistral-large-latest", messages },
  modelToCall: "mistral-large-latest",
  provider: "mistral",
  targetFormat: "openai",
  credentials: {},
});
const again = await prepareUpstreamBody({
  translatedBody: {
    model: "mistral-large-latest",
    messages: [
      ...messages,
      { role: "assistant", content: "hi" },
      { role: "user", content: "more" },
    ],
  },
  modelToCall: "mistral-large-latest",
  provider: "mistral",
  targetFormat: "openai",
  credentials: {},
});
check(
  "mistral Chat body gets a prompt_cache_key",
  typeof sent.prompt_cache_key === "string" && (sent.prompt_cache_key as string).length > 0,
  String(sent.prompt_cache_key)
);
check("the key stays the same on the next turn", sent.prompt_cache_key === again.prompt_cache_key);
const off = await prepareUpstreamBody({
  translatedBody: { model: "m", messages },
  modelToCall: "m",
  provider: "mistral",
  targetFormat: "openai",
  credentials: { providerSpecificData: { cache: { supportsPromptCaching: false } } },
});
check("a connection that turns caching off gets no key", off.prompt_cache_key === undefined);

// ── OpenRouter ──
check(
  "openrouter anthropic/* keeps cache_control",
  policy.providerHonorsOpenAIFormatCacheControl(
    "openrouter",
    null,
    "anthropic/claude-sonnet-4.5"
  ) === true
);
check(
  "OpenRouter + ANTHROPIC/ (any case) keeps cache_control",
  policy.providerHonorsOpenAIFormatCacheControl("OpenRouter", null, "Anthropic/Claude-Opus-4.1") ===
    true
);
check(
  "openrouter other families stay stripped",
  policy.providerHonorsOpenAIFormatCacheControl("openrouter", null, "google/gemini-2.5-pro") ===
    false &&
    policy.providerHonorsOpenAIFormatCacheControl("openrouter", null, "qwen/qwen3-coder") === false
);
check(
  "a model that only contains 'anthropic/' later does not count",
  policy.providerHonorsOpenAIFormatCacheControl("openrouter", null, "x/anthropic/claude") === false
);
check(
  "openrouter without a model: unchanged (stripped)",
  policy.providerHonorsOpenAIFormatCacheControl("openrouter") === false
);
check(
  "a strip override beats the anthropic family",
  policy.providerHonorsOpenAIFormatCacheControl(
    "openrouter",
    { cacheControlPassthrough: "strip" },
    "anthropic/claude-sonnet-4.5"
  ) === false
);
check(
  "another provider with an anthropic/ model id is not changed",
  policy.providerHonorsOpenAIFormatCacheControl("together", null, "anthropic/claude") === false
);
check(
  "openrouter anthropic/* counts as caching",
  policy.providerSupportsCaching("openrouter", "openai", null, "anthropic/claude-sonnet-4.5") ===
    true
);
check(
  "openrouter other family is not caching",
  policy.providerSupportsCaching("openrouter", "openai", null, "openai/gpt-5") === false
);
check(
  "a caching=false override wins for openrouter anthropic",
  policy.providerSupportsCaching(
    "openrouter",
    "openai",
    { supportsPromptCaching: false },
    "anthropic/claude-sonnet-4.5"
  ) === false
);
const base = {
  userAgent: "claude-cli/2.1.0 (external, cli)",
  isCombo: false,
  targetProvider: "openrouter",
  targetFormat: "openai",
};
check(
  "Claude Code + openrouter anthropic/*: preserve",
  policy.shouldPreserveCacheControl({ ...base, targetModel: "anthropic/claude-sonnet-4.5" }) ===
    true
);
check(
  "Claude Code + openrouter other family: not preserved",
  policy.shouldPreserveCacheControl({ ...base, targetModel: "google/gemini-2.5-pro" }) === false
);
check(
  "Claude Code + openrouter without a model: not preserved",
  policy.shouldPreserveCacheControl(base) === false
);

// ── Unchanged providers ──
check(
  "openai still auto-caching, no markers",
  policy.providerSupportsCaching("openai") &&
    !policy.providerHonorsOpenAIFormatCacheControl("openai")
);
check(
  "alibaba still takes markers",
  policy.providerHonorsOpenAIFormatCacheControl("alibaba") === true
);

console.log(failed === 0 ? "PASS  check-cache-provider-policy" : `FAIL  ${failed} case(s)`);
process.exit(failed === 0 ? 0 : 1);
