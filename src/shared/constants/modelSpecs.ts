/**
 * Centralized specifications for AI Models.
 * Contains maximum token caps and thinking budgets to prevent API errors
 * when clients request more than the model supports.
 */

export interface ModelSpec {
  maxOutputTokens?: number;
  contextWindow?: number;
  defaultThinkingBudget?: number;
  thinkingBudgetCap?: number;
  thinkingOverhead?: number; // token buffer for thinking
  adaptiveMaxTokens?: number; // tokens available for output while thinking is on
  aliases?: string[]; // alternate IDs for this model
  supportsThinking?: boolean;
  supportsTools?: boolean;
  supportsVision?: boolean;
  // Model defaults to adaptive thinking and REJECTS an explicit `thinking.type:"disabled"`
  // (upstream returns 400). Used to normalize the request when a combo/route substitutes
  // this model after the client already chose `disabled`.
  rejectsThinkingDisabled?: boolean;
  // Model ONLY supports adaptive thinking: manual extended thinking was removed. Sending
  // `thinking.type:"enabled"` or any `thinking.budget_tokens` returns HTTP 400; reasoning
  // is steered exclusively by `output_config.effort` (low/medium/high/xhigh/max). True for
  // Claude Opus 4.7 and later (Opus 4.7/4.8/5, Fable 5). Per Anthropic's migration guide,
  // any request that tries to set a fixed thinking budget gets a 400 error.
  adaptiveThinkingOnly?: boolean;
  // Highest effort accepted while `thinking.type:"disabled"` is present. Claude Opus 5
  // rejects disabled thinking with xhigh/max, while accepting it through high.
  maxEffortWhenThinkingDisabled?: "high";
  // Explicit operator override for the no-thinking gateway alias. When unset,
  // the catalog auto-advertises a `no-think/…` variant for
  // Claude-family thinking-capable models that honor `disabled`. Set `true` to force the
  // variant on for any other model, or `false` to suppress it. See open-sse/utils/noThinkingAlias.ts.
  noThinkingAlias?: boolean;
  // Per-model default reasoning effort. When the incoming request carries no
  // `reasoning_effort` / `reasoning` / `thinking` field of any shape, the resolved
  // upstream model's `defaultReasoningEffort` is injected as `reasoning_effort` on the
  // OpenAI-format dispatch path before the request leaves the gateway. An explicit
  // client value — including one forwarded verbatim through a combo leg — always wins;
  // this is a no-op for it. Unset preserves current behavior (no injection). Lets an
  // operator strip-by-default a thinks-by-default model (measured: gemini-flash-lite
  // burns ~277 reasoning tokens on a plain request; `reasoning_effort:"none"` → 0)
  // without patching every client. See open-sse/services/defaultReasoningEffort.ts.
  defaultReasoningEffort?: "none" | "low" | "medium" | "high";
}

const BEDROCK_CLAUDE_ALIASES = (...modelIds: string[]) => [
  ...new Set(
    modelIds.flatMap((modelId) => [
      modelId,
      `anthropic.${modelId}`,
      `eu.anthropic.${modelId}`,
      `us.anthropic.${modelId}`,
      `global.anthropic.${modelId}`,
      `bedrock/anthropic.${modelId}`,
      `bedrock/eu.anthropic.${modelId}`,
      `bedrock/us.anthropic.${modelId}`,
      `bedrock/global.anthropic.${modelId}`,
    ])
  ),
];

// Provider discovery/sync sources can under-report GLM-5.2 IDs as 128K.
// Keep native/bare Z.AI GLM-5.2 context authoritative, but do not blindly apply
// it to every provider-wrapped alias: hosted providers can and do cap lower.
const AUTHORITATIVE_CONTEXT_WINDOW_MODEL_IDS = new Set(["glm-5.2", "glm-5.2-high", "glm-5.2-max"]);
const AUTHORITATIVE_PROVIDER_CONTEXT_WINDOWS = new Map<string, number>([
  ["cloudflare-ai/@cf/zai-org/glm-5.2", 262144],
  // Hugging Face Router has 1M-capable backends, but bare routing can select
  // lower-context providers (notably Together at 262K), so advertise a safe floor
  // unless the caller can pin a 1M-capable backend.
  ["huggingface/zai-org/glm-5.2", 262144],
  ["opencode/glm-5.2", 1000000],
  ["opencode-zen/glm-5.2", 1000000],
  ["opencode-go/glm-5.2", 1000000],
  ["zenmux/z-ai/glm-5.2", 1000000],
  ["zenmux/z-ai/glm-5.2-free", 1000000],
]);

const GPT_5_6_MODEL_SPEC = {
  maxOutputTokens: 128000,
  contextWindow: 1050000,
  // Reserve 32K for visible response: thinking + response must both fit
  // under maxOutputTokens. A cap equal to maxOutputTokens leaves zero room
  // for the actual response when thinking consumes the full budget.
  thinkingBudgetCap: 96000,
  supportsThinking: true,
  supportsTools: true,
  supportsVision: true,
} satisfies ModelSpec;

const GEMINI_35_FLASH_MODEL_SPEC = {
  maxOutputTokens: 65536,
  contextWindow: 1048576,
  supportsThinking: false,
  supportsTools: true,
  supportsVision: true,
} satisfies ModelSpec;

export const MODEL_SPECS: Record<string, ModelSpec> = {
  "gpt-5.6": {
    ...GPT_5_6_MODEL_SPEC,
    aliases: ["openai/gpt-5.6"],
  },
  "gpt-5.6-sol": {
    ...GPT_5_6_MODEL_SPEC,
    aliases: ["openai/gpt-5.6-sol"],
  },
  "gpt-5.6-terra": {
    ...GPT_5_6_MODEL_SPEC,
    aliases: ["openai/gpt-5.6-terra"],
  },
  "gpt-5.6-luna": {
    ...GPT_5_6_MODEL_SPEC,
    aliases: ["openai/gpt-5.6-luna"],
  },

  "gpt-5.5": {
    maxOutputTokens: 128000,
    contextWindow: 1050000,
    supportsThinking: true,
    supportsTools: true,
    supportsVision: true,
  },

  "gpt-5.4": {
    maxOutputTokens: 131072,
    contextWindow: 409600,
    supportsThinking: true,
    supportsTools: true,
    supportsVision: true,
    aliases: ["openai/gpt-5.4"],
  },

  // ── GPT-4o family ──────────────────────────────────────────────
  "gpt-4o-mini": {
    maxOutputTokens: 16384,
    contextWindow: 128000,
    supportsThinking: false,
    supportsTools: true,
    supportsVision: true,
    aliases: ["openai/gpt-4o-mini"],
  },
  "gpt-4o": {
    maxOutputTokens: 16384,
    contextWindow: 128000,
    supportsThinking: false,
    supportsTools: true,
    supportsVision: true,
    aliases: ["openai/gpt-4o"],
  },

  // ── Gemini 2.5 and 3.5 Flash series ──────────────────────────────
  "gemini-2.5-flash": {
    maxOutputTokens: 65536,
    contextWindow: 1048576,
    // Real Google max thinking budget for 2.5-flash is 24576; declaring the
    // cap makes capThinkingBudget() actually clamp instead of passing values through.
    thinkingBudgetCap: 24576,
    supportsThinking: false,
    supportsTools: true,
    supportsVision: true,
  },
  "gemini-3.5-flash-extra-low": {
    ...GEMINI_35_FLASH_MODEL_SPEC,
    thinkingBudgetCap: 0,
  },
  "gemini-3.5-flash-low": { ...GEMINI_35_FLASH_MODEL_SPEC },
  "gemini-3-flash-agent": {
    ...GEMINI_35_FLASH_MODEL_SPEC,
    thinkingBudgetCap: 0,
  },

  // ── Gemini 3.6 Flash (Antigravity live tiers) ───────────────────
  // The model id itself selects the upstream 10k/4k/1k reasoning tier. Antigravity
  // still rejects client-supplied thinking parameters, so keep the explicit-parameter
  // capability aligned with the existing Gemini 3.5 tier ids.
  "gemini-3.6-flash-high": { ...GEMINI_35_FLASH_MODEL_SPEC },
  "gemini-3.6-flash-medium": { ...GEMINI_35_FLASH_MODEL_SPEC },
  "gemini-3.6-flash-low": { ...GEMINI_35_FLASH_MODEL_SPEC },

  // ── Gemini 3 Flash series ───────────────────────────────────────
  "gemini-3-flash": {
    maxOutputTokens: 65536,
    contextWindow: 1048576,
    defaultThinkingBudget: 0,
    thinkingBudgetCap: 0,
    supportsThinking: false,
    supportsTools: true,
    supportsVision: true,
    aliases: ["gemini-3-flash-preview", "gemini-3.1-flash-lite-preview"],
  },

  // ── Gemini 3.1 Pro ───────────────────────────────────────────────
  "gemini-3.1-pro": {
    maxOutputTokens: 65535,
    contextWindow: 1048576,
    defaultThinkingBudget: 24576,
    thinkingBudgetCap: 32768,
    thinkingOverhead: 1000,
    supportsThinking: true,
    supportsTools: true,
    supportsVision: true,
    aliases: [
      "gemini-pro-agent",
      "gemini-3.1-pro-high",
      "gemini-3-pro-high",
      "gemini-3-pro-preview",
      "gemini-3.1-pro-preview",
      "gemini-3.1-pro-preview-customtools",
    ],
  },

  // ── Gemini 3.1 Pro Low (deprecated, kept for back-compat) ────────
  "gemini-3.1-pro-low": {
    maxOutputTokens: 65535,
    contextWindow: 1048576,
    defaultThinkingBudget: 8192,
    thinkingBudgetCap: 16000,
    supportsThinking: true,
    supportsTools: true,
    supportsVision: true,
    aliases: ["gemini-3-pro-low"],
  },

  // ── Gemini 3.5 Flash ─────────────────────────────────────────────
  "gemini-3.5-flash": {
    ...GEMINI_35_FLASH_MODEL_SPEC,
    aliases: ["gemini-3.5-flash-high"],
  },

  // ── Claude Opus 4.5 ─────────────────────────────────────────────
  // Anthropic's model table: 64K output, the same as the dated id below (the Anthropic API-key
  // provider sends this dashed alias).
  "claude-opus-4-5": {
    maxOutputTokens: 64000,
    contextWindow: 200000,
    defaultThinkingBudget: 10000,
    thinkingBudgetCap: 32000,
    supportsThinking: true,
    supportsTools: true,
    supportsVision: true,
  },

  // ── Claude Sonnet 4.5 ───────────────────────────────────────────
  "claude-sonnet-4-5": {
    maxOutputTokens: 64000,
    contextWindow: 200000,
    thinkingBudgetCap: 62000,
    supportsThinking: true,
    supportsTools: true,
    supportsVision: true,
    aliases: BEDROCK_CLAUDE_ALIASES("claude-sonnet-4-5", "claude-sonnet-4-5-20250929"),
  },

  // ── Claude Opus 4.5 (full ID — overrides prefix match on claude-opus-4-5) ──
  "claude-opus-4-5-20251101": {
    maxOutputTokens: 64000,
    contextWindow: 200000,
    defaultThinkingBudget: 10000,
    thinkingBudgetCap: 32000,
    supportsThinking: true,
    supportsTools: true,
    supportsVision: true,
    // The dotted id is the one Kiro's model list and the `anthropic` registry use.
    aliases: ["claude-opus-4.5"],
  },

  // ── Claude Sonnet 4.6 ───────────────────────────────────────────
  "claude-sonnet-4-6": {
    // Anthropic's model table: 1M context, 128K output.
    maxOutputTokens: 128000,
    contextWindow: 1000000,
    thinkingBudgetCap: 62000,
    supportsThinking: true,
    supportsTools: true,
    supportsVision: true,
    aliases: BEDROCK_CLAUDE_ALIASES("claude-sonnet-4-6", "claude-sonnet-4.6"),
  },

  // ── Claude Sonnet 5 ─────────────────────────────────────────────
  "claude-sonnet-5": {
    // 1M context, 128K max output. Adaptive-thinking-only (manual
    // budget_tokens / thinking.type:"enabled" return 400; effort-steered);
    // unlike Fable 5 it still accepts thinking.type:"disabled".
    maxOutputTokens: 128000,
    contextWindow: 1000000,
    defaultThinkingBudget: 32000,
    thinkingBudgetCap: 120000,
    supportsThinking: true,
    supportsTools: true,
    supportsVision: true,
    adaptiveThinkingOnly: true,
    aliases: BEDROCK_CLAUDE_ALIASES("claude-sonnet-5"),
  },

  // ── Claude Opus 4.6 ─────────────────────────────────────────────
  "claude-opus-4-6": {
    maxOutputTokens: 128000,
    contextWindow: 1000000,
    // Anthropic accepts thinking.budget_tokens in [1024, 128000]; cap
    // a bit below to leave headroom for the visible response within
    // max_tokens (thinking + response must both fit under max_tokens).
    defaultThinkingBudget: 32000,
    thinkingBudgetCap: 120000,
    supportsThinking: true,
    supportsTools: true,
    supportsVision: true,
    aliases: BEDROCK_CLAUDE_ALIASES("claude-opus-4-6", "claude-opus-4.6"),
  },

  // ── Claude Opus 4.7 ─────────────────────────────────────────────
  "claude-opus-4-7": {
    maxOutputTokens: 128000,
    contextWindow: 1000000,
    // Opus 4.7 removed manual extended thinking: a fixed `thinking.budget_tokens`
    // (or `thinking.type:"enabled"`) returns 400. Reasoning is adaptive-only and
    // steered by `output_config.effort`. defaultThinkingBudget/thinkingBudgetCap
    // are retained only as caps for any legacy budget path; the request flow
    // collapses manual thinking to adaptive before dispatch (see adaptiveThinkingOnly).
    defaultThinkingBudget: 32000,
    thinkingBudgetCap: 120000,
    supportsThinking: true,
    supportsTools: true,
    supportsVision: true,
    adaptiveThinkingOnly: true,
    aliases: BEDROCK_CLAUDE_ALIASES("claude-opus-4-7", "claude-opus-4.7"),
  },

  // ── Claude Fable 5 ──────────────────────────────────────────────
  "claude-fable-5": {
    maxOutputTokens: 128000,
    contextWindow: 1000000,
    defaultThinkingBudget: 32000,
    thinkingBudgetCap: 120000,
    supportsThinking: true,
    supportsTools: true,
    supportsVision: true,
    // Fable 5 defaults to adaptive thinking and rejects `thinking.type:"disabled"`.
    rejectsThinkingDisabled: true,
    // …and, like Opus 4.7+, rejects manual budgets/`type:"enabled"` (adaptive-only).
    adaptiveThinkingOnly: true,
    aliases: BEDROCK_CLAUDE_ALIASES("claude-fable-5"),
  },

  // ── Claude Opus 5 ───────────────────────────────────────────────
  "claude-opus-5": {
    maxOutputTokens: 128000,
    contextWindow: 1000000,
    defaultThinkingBudget: 32000,
    thinkingBudgetCap: 120000,
    supportsThinking: true,
    supportsTools: true,
    supportsVision: true,
    adaptiveThinkingOnly: true,
    maxEffortWhenThinkingDisabled: "high",
    aliases: BEDROCK_CLAUDE_ALIASES("claude-opus-5"),
  },

  // ── Claude Opus 4.8 ─────────────────────────────────────────────
  "claude-opus-4-8": {
    maxOutputTokens: 128000,
    contextWindow: 1000000,
    // Opus 4.8 inherits Opus 4.7's adaptive thinking constraints: no fixed
    // thinking budget requests, with effort controlled by output_config.
    defaultThinkingBudget: 32000,
    thinkingBudgetCap: 120000,
    supportsThinking: true,
    supportsTools: true,
    supportsVision: true,
    adaptiveThinkingOnly: true,
    aliases: BEDROCK_CLAUDE_ALIASES("claude-opus-4-8", "claude-opus-4.8", "claude-opus-4.8-fast"),
  },

  // ── Claude Sonnet 4.5 ───────────────────────────────────────────
  "claude-sonnet-4-5-20250929": {
    maxOutputTokens: 64000,
    contextWindow: 200000,
    thinkingBudgetCap: 62000,
    supportsThinking: true,
    supportsTools: true,
    supportsVision: true,
    aliases: ["claude-sonnet-4.5"],
  },

  // ── Current Claude models (Anthropic's model table): 1M context, 128K output, adaptive
  // thinking only (budget_tokens is a 400). Opus 5.5, Sonnet 5.5 and Fable 5.x also refuse
  // thinking "disabled"; Haiku 5.5 accepts it only up to effort high.
  "claude-opus-5-5": {
    maxOutputTokens: 128000,
    contextWindow: 1000000,
    defaultThinkingBudget: 32000,
    thinkingBudgetCap: 120000,
    supportsThinking: true,
    supportsTools: true,
    supportsVision: true,
    adaptiveThinkingOnly: true,
    rejectsThinkingDisabled: true,
    aliases: BEDROCK_CLAUDE_ALIASES("claude-opus-5-5", "claude-opus-5.5"),
  },
  "claude-sonnet-5-5": {
    maxOutputTokens: 128000,
    contextWindow: 1000000,
    defaultThinkingBudget: 32000,
    thinkingBudgetCap: 120000,
    supportsThinking: true,
    supportsTools: true,
    supportsVision: true,
    adaptiveThinkingOnly: true,
    rejectsThinkingDisabled: true,
    aliases: BEDROCK_CLAUDE_ALIASES("claude-sonnet-5-5", "claude-sonnet-5.5"),
  },
  "claude-fable-5-1": {
    maxOutputTokens: 128000,
    contextWindow: 1000000,
    defaultThinkingBudget: 32000,
    thinkingBudgetCap: 120000,
    supportsThinking: true,
    supportsTools: true,
    supportsVision: true,
    adaptiveThinkingOnly: true,
    rejectsThinkingDisabled: true,
    aliases: BEDROCK_CLAUDE_ALIASES("claude-fable-5-1", "claude-fable-5.1"),
  },
  "claude-fable-5-2": {
    maxOutputTokens: 128000,
    contextWindow: 1000000,
    defaultThinkingBudget: 32000,
    thinkingBudgetCap: 120000,
    supportsThinking: true,
    supportsTools: true,
    supportsVision: true,
    adaptiveThinkingOnly: true,
    rejectsThinkingDisabled: true,
    aliases: BEDROCK_CLAUDE_ALIASES("claude-fable-5-2", "claude-fable-5.2"),
  },
  // Mythos models share the API surface of the Fable model of the same version.
  "claude-mythos-5": {
    maxOutputTokens: 128000,
    contextWindow: 1000000,
    defaultThinkingBudget: 32000,
    thinkingBudgetCap: 120000,
    supportsThinking: true,
    supportsTools: true,
    supportsVision: true,
    adaptiveThinkingOnly: true,
    rejectsThinkingDisabled: true,
    aliases: BEDROCK_CLAUDE_ALIASES("claude-mythos-5", "claude-mythos-5"),
  },
  "claude-mythos-5-1": {
    maxOutputTokens: 128000,
    contextWindow: 1000000,
    defaultThinkingBudget: 32000,
    thinkingBudgetCap: 120000,
    supportsThinking: true,
    supportsTools: true,
    supportsVision: true,
    adaptiveThinkingOnly: true,
    rejectsThinkingDisabled: true,
    aliases: BEDROCK_CLAUDE_ALIASES("claude-mythos-5-1", "claude-mythos-5.1"),
  },
  "claude-mythos-5-2": {
    maxOutputTokens: 128000,
    contextWindow: 1000000,
    defaultThinkingBudget: 32000,
    thinkingBudgetCap: 120000,
    supportsThinking: true,
    supportsTools: true,
    supportsVision: true,
    adaptiveThinkingOnly: true,
    rejectsThinkingDisabled: true,
    aliases: BEDROCK_CLAUDE_ALIASES("claude-mythos-5-2", "claude-mythos-5.2"),
  },
  "claude-haiku-5-5": {
    maxOutputTokens: 128000,
    contextWindow: 1000000,
    defaultThinkingBudget: 32000,
    thinkingBudgetCap: 120000,
    supportsThinking: true,
    supportsTools: true,
    supportsVision: true,
    adaptiveThinkingOnly: true,
    maxEffortWhenThinkingDisabled: "high",
    aliases: BEDROCK_CLAUDE_ALIASES("claude-haiku-5-5", "claude-haiku-5.5"),
  },

  // ── Claude Haiku 4.5 ────────────────────────────────────────────
  "claude-haiku-4-5-20251001": {
    maxOutputTokens: 64000,
    contextWindow: 200000,
    thinkingBudgetCap: 62000,
    supportsThinking: true,
    supportsTools: true,
    supportsVision: true,
    aliases: ["claude-haiku-4.5"],
  },

  // ── Kimi K3 (Moonshot API — 1M context/output, native vision) ────
  // `k3` is the Kimi Coding / kimi-coding-apikey wire id.
  "kimi-k3": {
    maxOutputTokens: 1048576,
    contextWindow: 1048576,
    thinkingBudgetCap: 32768,
    supportsThinking: true,
    supportsTools: true,
    supportsVision: true,
    aliases: ["k3"],
  },

  // ── Kimi K2.6 (Moonshot API — 262K native) ──────────────────────
  "kimi-k2.6": {
    maxOutputTokens: 262144,
    contextWindow: 262144,
    thinkingBudgetCap: 32768,
    supportsThinking: true,
    supportsTools: true,
    supportsVision: true,
    aliases: ["kimi-k2.6-thinking"],
  },

  // ── Kimi K2.7 Code (Moonshot — 262K native, parity with K2.6) ───
  // Importing this via Ollama Cloud's sparse /v1/models gave it no caps, so it
  // fell back to the 128K/8K defaults and lost vision/thinking. Pin the real values.
  "kimi-k2.7-code": {
    maxOutputTokens: 262144,
    contextWindow: 262144,
    thinkingBudgetCap: 32768,
    supportsThinking: true,
    supportsTools: true,
    supportsVision: true,
    aliases: ["kimi-k2.7", "kimi-k2.7-code-thinking", "kimi-k2.7-code-highspeed"],
  },

  // ── Kimi K2.5 (Moonshot — 262K native, parity with K2.6) ────────
  "kimi-k2.5": {
    maxOutputTokens: 262144,
    contextWindow: 262144,
    thinkingBudgetCap: 32768,
    supportsThinking: true,
    supportsTools: true,
    supportsVision: true,
    aliases: ["kimi-k2.5-thinking"],
  },

  // ── Qwen3.x Plus / Max (Bailian — multimodal text/image/video, 1M context) ─
  "qwen3-max": {
    maxOutputTokens: 65536,
    contextWindow: 1000000,
    thinkingBudgetCap: 38912,
    supportsThinking: true,
    supportsTools: true,
    supportsVision: true,
    aliases: ["qwen3.7-max", "qwen3-max-2026-01-23"],
  },
  "qwen3.8-max-preview": {
    maxOutputTokens: 65536,
    contextWindow: 1000000,
    thinkingBudgetCap: 38912,
    supportsThinking: true,
    supportsTools: true,
    supportsVision: true,
  },
  "qwen3.6-plus": {
    maxOutputTokens: 65536,
    contextWindow: 1000000,
    thinkingBudgetCap: 38912,
    supportsThinking: true,
    supportsTools: true,
    supportsVision: true,
  },
  "qwen3.5-plus": {
    maxOutputTokens: 65536,
    contextWindow: 1000000,
    thinkingBudgetCap: 38912,
    supportsThinking: true,
    supportsTools: true,
    supportsVision: true,
  },

  // ── Xiaomi MiMo V2.5 (1M context, consensus across 7+ sync sources) ──
  // Vision: ONLY mimo-v2.5 and mimo-v2-omni accept images per Xiaomi's docs
  // (mimo.mi.com .../image-understanding). The *-pro chat models are TEXT-ONLY;
  // models.dev mislabels them (hermes-agent#18884) — a hard override in
  // src/lib/modelCapabilities.ts also beats that wrong synced attachment.
  "mimo-v2.5-pro": {
    maxOutputTokens: 131072,
    contextWindow: 1048576,
    supportsTools: true,
    supportsVision: false,
  },
  "mimo-v2.5": {
    maxOutputTokens: 131072,
    contextWindow: 1048576,
    supportsTools: true,
    supportsVision: true,
  },
  "mimo-v2-pro": {
    maxOutputTokens: 131072,
    contextWindow: 262144,
    supportsTools: true,
    supportsVision: false,
  },
  "mimo-v2-omni": {
    maxOutputTokens: 131072,
    contextWindow: 262144,
    supportsTools: true,
    supportsVision: true,
  },
  "mimo-v2-flash": {
    maxOutputTokens: 65536,
    contextWindow: 262144,
    supportsTools: true,
  },

  // ── Z.AI GLM-5.2 (1M context, 128K max output, effort tiers) ────
  "glm-5.2": {
    maxOutputTokens: 131072,
    contextWindow: 1000000,
    thinkingBudgetCap: 38912,
    supportsThinking: true,
    supportsTools: true,
  },
  "glm-5.2-high": {
    maxOutputTokens: 131072,
    contextWindow: 1000000,
    thinkingBudgetCap: 38912,
    supportsThinking: true,
    supportsTools: true,
  },
  "glm-5.2-max": {
    maxOutputTokens: 131072,
    contextWindow: 1000000,
    thinkingBudgetCap: 38912,
    supportsThinking: true,
    supportsTools: true,
  },

  // ── Z.AI GLM-5.x (200K context, 128K max output) ─────────────────
  "glm-5.1": {
    maxOutputTokens: 128000,
    contextWindow: 200000,
    thinkingBudgetCap: 38912,
    supportsThinking: true,
    supportsTools: true,
  },
  "glm-5": {
    maxOutputTokens: 128000,
    contextWindow: 200000,
    thinkingBudgetCap: 38912,
    supportsThinking: true,
    supportsTools: true,
  },

  // ── MiniMax M3 (1M context, 512K max output) ─────────────────────
  // max output verified against MiniMax docs / OpenRouter / Artificial
  // Analysis (Nov 2025 launch): 1,048,576-token context, up to 512K output.
  "minimax-m3": {
    maxOutputTokens: 512000,
    contextWindow: 1048576,
    thinkingBudgetCap: 32768,
    supportsThinking: true,
    supportsTools: true,
    aliases: ["MiniMax-M3", "MiniMaxAI/MiniMax-M3"],
  },

  // ── MiniMax M2.x (200K context family) ───────────────────────────
  "minimax-m2.7": {
    maxOutputTokens: 131072,
    contextWindow: 204800,
    thinkingBudgetCap: 32768,
    supportsThinking: true,
    supportsTools: true,
    aliases: ["MiniMax-M2.7", "MiniMaxAI/MiniMax-M2.7"],
  },
  "minimax-m2.5": {
    maxOutputTokens: 131072,
    contextWindow: 200000,
    thinkingBudgetCap: 32768,
    supportsThinking: true,
    supportsTools: true,
    aliases: ["MiniMax-M2.5"],
  },

  // ── DeepSeek V4 (1M context, 384K max output) ────────────────────
  "deepseek-v4-pro": {
    maxOutputTokens: 384000,
    contextWindow: 1000000,
    // Reserve 4K for visible response: thinking + response must both fit
    // under maxOutputTokens. A cap equal to maxOutputTokens leaves zero room
    // for the actual response when thinking consumes the full budget.
    thinkingBudgetCap: 380000,
    supportsThinking: true,
    supportsTools: true,
  },
  "deepseek-v4-flash": {
    maxOutputTokens: 384000,
    contextWindow: 1000000,
    thinkingBudgetCap: 380000,
    supportsThinking: true,
    supportsTools: true,
  },

  // ── Tencent Hunyuan 3 Preview ────────────────────────────────────
  "hy3-preview": {
    maxOutputTokens: 262144,
    contextWindow: 262144,
    thinkingBudgetCap: 32768,
    supportsThinking: true,
    supportsTools: true,
  },

  // Defaults
  __default__: {},
};

export function getCanonicalModelSpecId(modelId: string): string | null {
  if (MODEL_SPECS[modelId]) return modelId;

  // Case-insensitive lookups: upstream model ids are often capitalized
  // (e.g. "MiniMax-M2.7") while specs/aliases use lowercase ids.
  const lower = modelId.toLowerCase();

  // Exact match (case-insensitive)
  for (const canonical of Object.keys(MODEL_SPECS)) {
    if (canonical.toLowerCase() === lower) return canonical;
  }

  // Buscas por alias (case-insensitive)
  for (const [canonical, spec] of Object.entries(MODEL_SPECS)) {
    if (spec.aliases?.some((alias) => alias.toLowerCase() === lower)) return canonical;
  }

  // Prefix matching (case-insensitive)
  for (const key of Object.keys(MODEL_SPECS)) {
    if (key !== "__default__" && lower.startsWith(key.toLowerCase())) return key;
  }

  return null;
}

export function getModelSpec(modelId: string): ModelSpec | undefined {
  const canonical = getCanonicalModelSpecId(modelId);
  return canonical ? MODEL_SPECS[canonical] : undefined;
}

export function getAuthoritativeContextWindow(modelId: string | null | undefined): number | null {
  if (typeof modelId !== "string" || modelId.length === 0) return null;
  const normalized = modelId.toLowerCase();
  for (const canonical of AUTHORITATIVE_CONTEXT_WINDOW_MODEL_IDS) {
    if (canonical.toLowerCase() === normalized)
      return MODEL_SPECS[canonical]?.contextWindow ?? null;
  }
  return null;
}

export function getAuthoritativeProviderContextWindow(
  provider: string | null | undefined,
  modelId: string | null | undefined
): number | null {
  if (typeof provider !== "string" || typeof modelId !== "string") return null;
  const key = `${provider}/${modelId}`.toLowerCase();
  return AUTHORITATIVE_PROVIDER_CONTEXT_WINDOWS.get(key) ?? null;
}

/** Providers that speak Anthropic's own Messages API, where the per-model rules below hold. */
const DIRECT_ANTHROPIC_PROVIDERS = new Set(["anthropic", "claude"]);

/**
 * Normalize a request's `thinking` field against the (possibly combo-substituted) target model.
 *
 * A combo/route can swap the upstream model AFTER the client already chose its `thinking`
 * value, and Claude Code sends `thinking:{type:"disabled"}` for its internal helper calls.
 * For a model flagged `rejectsThinkingDisabled` that value is a 400.
 *
 * On Anthropic's own API (`provider` anthropic or claude) the request still asks for no
 * thinking, so it gets what the API reference recommends for that model instead:
 *   - Sonnet 5.5: `{type: "between_tools"}` (no other field), effort at most high;
 *   - Fable 5.x, Mythos, Opus 5.5 (thinking is always on): no `thinking`, effort "low".
 * `between_tools` is Sonnet 5.5's own value; sent to another model it is read as that model's
 * "off". Other providers keep the earlier rule: the refused value is dropped.
 */
export function normalizeThinkingForModel<T extends Record<string, unknown>>(
  body: T,
  modelId: string,
  provider?: string | null
): T {
  const thinking = body?.thinking as Record<string, unknown> | undefined;
  if (!thinking || typeof thinking !== "object") return body;
  const direct = !!provider && DIRECT_ANTHROPIC_PROVIDERS.has(provider);
  const spec = getModelSpec(modelId);
  const bareId = String(modelId || "")
    .toLowerCase()
    .replace(/^.*\//, "");
  const isSonnet55 = getCanonicalModelSpecId(bareId) === "claude-sonnet-5-5";
  const askedOff = thinking.type === "disabled" || (direct && thinking.type === "between_tools");
  if (!askedOff) return body;

  const record = { ...(body as Record<string, unknown>) };
  const outputConfig =
    record.output_config && typeof record.output_config === "object"
      ? { ...(record.output_config as Record<string, unknown>) }
      : null;

  if (direct && isSonnet55) {
    record.thinking = { type: "between_tools" };
    const effort = String(outputConfig?.effort || "").toLowerCase();
    if (outputConfig && (effort === "xhigh" || effort === "max")) {
      record.output_config = { ...outputConfig, effort: "high" };
    }
    return record as T;
  }
  if (spec?.rejectsThinkingDisabled) {
    delete record.thinking;
    if (direct) record.output_config = { ...(outputConfig || {}), effort: "low" };
    return record as T;
  }
  if (direct && thinking.type === "between_tools") {
    record.thinking = { type: "disabled" };
    return record as T;
  }
  return body;
}

export function capMaxOutputTokens(modelId: string, requested?: number): number | undefined {
  const spec = getModelSpec(modelId);
  const cap = spec?.maxOutputTokens;
  const hasRequested = typeof requested === "number" && Number.isFinite(requested);
  if (typeof cap !== "number") return hasRequested ? requested : undefined;
  return hasRequested ? Math.min(requested, cap) : cap;
}

export function getDefaultThinkingBudget(modelId: string): number {
  return getModelSpec(modelId)?.defaultThinkingBudget ?? 0;
}

/**
 * True when the resolved model only supports adaptive thinking and rejects manual
 * extended thinking. For these models (Claude Opus 4.7+/Fable 5) a `thinking.type:"enabled"`
 * or any `thinking.budget_tokens` is a hard 400 — reasoning must be steered via
 * `output_config.effort`. Used by the request flow to collapse manual thinking to
 * `{type:"adaptive"}` before dispatch. Matches dated/Bedrock aliases via getModelSpec.
 */
export function isAdaptiveThinkingOnly(modelId: string | null | undefined): boolean {
  if (typeof modelId !== "string" || modelId.length === 0) return false;
  return getModelSpec(modelId)?.adaptiveThinkingOnly === true;
}

export function getMaxEffortWhenThinkingDisabled(
  modelId: string | null | undefined
): "high" | null {
  if (typeof modelId !== "string" || modelId.length === 0) return null;
  return getModelSpec(modelId)?.maxEffortWhenThinkingDisabled ?? null;
}

export function capThinkingBudget(modelId: string, budget: number): number {
  const cap = getModelSpec(modelId)?.thinkingBudgetCap ?? budget;
  return Math.min(budget, cap);
}

export function resolveModelAlias(modelId: string): string {
  for (const [canonical, spec] of Object.entries(MODEL_SPECS)) {
    if (spec.aliases?.includes(modelId)) return canonical;
  }
  return modelId;
}
