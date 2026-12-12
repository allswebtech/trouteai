/**
 * Pricing data — inference-hosts family (serverless GPU / OSS-model hosts + aggregator gateways).
 * Pure data; merged by default-pricing.ts via spread (god-file decomposition; semantic split).
 */

export const DEFAULT_PRICING_INFERENCE = {
  agentrouter: {
    auto: { input: 2.0, output: 8.0 },
  },
  openrouter: {
    auto: {
      input: 2.0,
      output: 8.0,
      cached: 1.0,
      reasoning: 12.0,
      cache_creation: 2.0,
    },
  },
  orcarouter: {
    // Orca's own USD/1M base rates, verified 2026-10-08 at
    // https://www.orcarouter.ai/pricing and /models/<full model id>.
    // These are token-price estimates, not exact billed cost. The current
    // calculator does not apply context tiers or timed multipliers.
    // GPT >272k uses 10/45/1 upstream; this row is the <=272k base tier.
    "openai/gpt-5.5": { input: 5, output: 30, cached: 0.5 },
    "anthropic/claude-opus-4.8": { input: 5, output: 25, cached: 0.5, cache_creation: 6.25 },
    "grok/grok-4.3": { input: 1.25, output: 2.5, cached: 0.2 },
    // DeepSeek applies 2x at 01:00–04:00 and 06:00–10:00 UTC upstream.
    "deepseek/deepseek-v4-pro": { input: 0.66, output: 1.98, cached: 0.022 },
    "minimax/minimax-m2.7": { input: 0.3, output: 1.2, cached: 0.06, cache_creation: 0.375 },
    "qwen/qwen3.7-max": { input: 1.25, output: 3.75, cached: 0.25, cache_creation: 1.563 },
    "google/gemini-3.6-flash": {
      input: 0.75,
      output: 3.75,
      cached: 0.075,
    },
    // orcarouter/auto has no fixed published rate. Keep it unpriced so budget
    // callers can fail closed; absent cache-write prices are not invented.
  },
  synthetic: {
    "hf:openai/gpt-oss-120b": {
      input: 0.1,
      output: 0.1,
      cached: 0.1,
      reasoning: 0,
      cache_creation: 0,
    },
    "hf:zai-org/GLM-5.2": {
      input: 1.4,
      output: 4.4,
      cached: 1.4,
      reasoning: 0,
      cache_creation: 0,
    },
    "hf:moonshotai/Kimi-K2.7-Code": {
      input: 0.95,
      output: 4,
      cached: 0.95,
      reasoning: 0,
      cache_creation: 0,
    },
    "hf:Qwen/Qwen3.6-27B": {
      input: 0.45,
      output: 3.6,
      cached: 0.45,
      reasoning: 0,
      cache_creation: 0,
    },
    "hf:MiniMaxAI/MiniMax-M3": {
      input: 0.6,
      output: 1.2,
      cached: 0.6,
      reasoning: 0,
      cache_creation: 0,
    },
    "hf:zai-org/GLM-4.7-Flash": {
      input: 0.1,
      output: 0.5,
      cached: 0.1,
      reasoning: 0,
      cache_creation: 0,
    },
    "hf:nvidia/NVIDIA-Nemotron-3-Super-120B-A12B-NVFP4": {
      input: 0.3,
      output: 1,
      cached: 0.3,
      reasoning: 0,
      cache_creation: 0,
    },
  },
  groq: {
    "openai/gpt-oss-120b": { input: 0, output: 0, cached: 0, reasoning: 0, cache_creation: 0 },
    "gpt-oss-120b": { input: 0, output: 0, cached: 0, reasoning: 0, cache_creation: 0 },
    "llama-3.3-70b-versatile": { input: 0, output: 0, cached: 0, reasoning: 0, cache_creation: 0 },
    "meta-llama/llama-4-maverick-17b-128e-instruct": {
      input: 0,
      output: 0,
      cached: 0,
      reasoning: 0,
      cache_creation: 0,
    },
    "qwen/qwen3-32b": { input: 0, output: 0, cached: 0, reasoning: 0, cache_creation: 0 },
  },
  fireworks: {
    "accounts/fireworks/models/gpt-oss-120b": {
      input: 0,
      output: 0,
      cached: 0,
      reasoning: 0,
      cache_creation: 0,
    },
    "gpt-oss-120b": { input: 0, output: 0, cached: 0, reasoning: 0, cache_creation: 0 },
    "accounts/fireworks/models/deepseek-v3p1": {
      input: 0,
      output: 0,
      cached: 0,
      reasoning: 0,
      cache_creation: 0,
    },
    "accounts/fireworks/models/llama-v3p3-70b-instruct": {
      input: 0,
      output: 0,
      cached: 0,
      reasoning: 0,
      cache_creation: 0,
    },
    "accounts/fireworks/models/qwen3-235b-a22b": {
      input: 0,
      output: 0,
      cached: 0,
      reasoning: 0,
      cache_creation: 0,
    },
  },
  // Developer-tier $/1M from cerebras.ai/pricing (2026-09-03).
  // Signup is a one-time $5 credit, not a $0 token grant — keep paid rates
  // so classifyTier cannot treat Cerebras as the free routing tier.
  cerebras: {
    "gpt-oss-120b": { input: 0.35, output: 0.75, cached: 0, reasoning: 0, cache_creation: 0 },
    "gemma-4-31b": { input: 0.4, output: 0.8, cached: 0, reasoning: 0, cache_creation: 0 },
    "zai-glm-4.7": { input: 2.25, output: 2.75, cached: 0, reasoning: 0, cache_creation: 0 },
    "llama-3.3-70b": { input: 0.85, output: 1.2, cached: 0, reasoning: 0, cache_creation: 0 },
    "llama-4-scout-17b-16e-instruct": {
      input: 0.2,
      output: 0.2,
      cached: 0,
      reasoning: 0,
      cache_creation: 0,
    },
    "qwen-3-235b-a22b-instruct-2507": {
      input: 0.6,
      output: 1.2,
      cached: 0,
      reasoning: 0,
      cache_creation: 0,
    },
    "qwen-3-32b": { input: 0.4, output: 0.8, cached: 0, reasoning: 0, cache_creation: 0 },
  },
  nvidia: {
    "nvidia/gpt-oss-120b": { input: 0, output: 0, cached: 0, reasoning: 0, cache_creation: 0 },
    "openai/gpt-oss-120b": { input: 0, output: 0, cached: 0, reasoning: 0, cache_creation: 0 },
    "gpt-oss-120b": { input: 0, output: 0, cached: 0, reasoning: 0, cache_creation: 0 },
    // NVIDIA hosted free endpoints. build.nvidia.com rate limits them and lists no
    // per-token price, so they are priced at zero. Without a row, usage is unpriced and
    // USD-limited API keys fail closed after one request.
    "meta/muse-glimmer-30b": { input: 0, output: 0, cached: 0, reasoning: 0, cache_creation: 0 },
    "poolside/laguna-xs-2.1": { input: 0, output: 0, cached: 0, reasoning: 0, cache_creation: 0 },
    "google/gemma-4-31b-it": { input: 0, output: 0, cached: 0, reasoning: 0, cache_creation: 0 },
    "google/diffusiongemma-26b-a4b-it": {
      input: 0,
      output: 0,
      cached: 0,
      reasoning: 0,
      cache_creation: 0,
    },
    "nvidia/nemotron-3-ultra-550b-a55b": {
      input: 0,
      output: 0,
      cached: 0,
      reasoning: 0,
      cache_creation: 0,
    },
    "nvidia/nemotron-3.5-lightning-30b-a3b": {
      input: 0,
      output: 0,
      cached: 0,
      reasoning: 0,
      cache_creation: 0,
    },
    "nvidia/nemotron-3-nano-omni-30b-a3b-reasoning": {
      input: 0,
      output: 0,
      cached: 0,
      reasoning: 0,
      cache_creation: 0,
    },
    // emergency fallback default (free endpoint). Without a row, usage is
    // unpriced and USD-limited API keys fail closed after one fallback.
    "nvidia/nemotron-3.5-super-vl-120b-a12b": {
      input: 0,
      output: 0,
      cached: 0,
      reasoning: 0,
      cache_creation: 0,
    },
    // GPT OSS 20B on the same free hosted endpoint tier (rationale).
    "openai/gpt-oss-20b": { input: 0, output: 0, cached: 0, reasoning: 0, cache_creation: 0 },
    "moonshotai/kimi-k3.1-pro": { input: 0, output: 0, cached: 0, reasoning: 0, cache_creation: 0 },
    "stepfun-ai/step-5-preview": {
      input: 0,
      output: 0,
      cached: 0,
      reasoning: 0,
      cache_creation: 0,
    },
  },
  nebius: {
    "openai/gpt-oss-120b": { input: 0, output: 0, cached: 0, reasoning: 0, cache_creation: 0 },
    "gpt-oss-120b": { input: 0, output: 0, cached: 0, reasoning: 0, cache_creation: 0 },
    "meta-llama/Llama-3.3-70B-Instruct": {
      input: 0,
      output: 0,
      cached: 0,
      reasoning: 0,
      cache_creation: 0,
    },
  },
  siliconflow: {
    "openai/gpt-oss-120b": { input: 0, output: 0, cached: 0, reasoning: 0, cache_creation: 0 },
    "gpt-oss-120b": { input: 0, output: 0, cached: 0, reasoning: 0, cache_creation: 0 },
    "deepseek-ai/DeepSeek-V3.2": {
      input: 0,
      output: 0,
      cached: 0,
      reasoning: 0,
      cache_creation: 0,
    },
    "deepseek-ai/DeepSeek-V3.1": {
      input: 0,
      output: 0,
      cached: 0,
      reasoning: 0,
      cache_creation: 0,
    },
    "deepseek-ai/DeepSeek-R1": { input: 0, output: 0, cached: 0, reasoning: 0, cache_creation: 0 },
    "Qwen/Qwen3-235B-A22B-Instruct-2507": {
      input: 0,
      output: 0,
      cached: 0,
      reasoning: 0,
      cache_creation: 0,
    },
    "Qwen/Qwen3-Coder-480B-A35B-Instruct": {
      input: 0,
      output: 0,
      cached: 0,
      reasoning: 0,
      cache_creation: 0,
    },
    "Qwen/Qwen3-32B": { input: 0, output: 0, cached: 0, reasoning: 0, cache_creation: 0 },
    "moonshotai/Kimi-K2.5": { input: 0, output: 0, cached: 0, reasoning: 0, cache_creation: 0 },
    "zai-org/GLM-4.7": { input: 0, output: 0, cached: 0, reasoning: 0, cache_creation: 0 },
    "baidu/ERNIE-4.5-300B-A47B": {
      input: 0,
      output: 0,
      cached: 0,
      reasoning: 0,
      cache_creation: 0,
    },
  },
  // OpenCode Go per-1M rates from https://opencode.ai/docs/go/ (2026-10-23). The models.dev
  // sync layer overrides these when it carries the same id.
  "opencode-go": {
    "kimi-k3.1-pro": {
      input: 2.0,
      output: 10.0,
      cached: 0.2,
      reasoning: 10.0,
      cache_creation: 2.0,
    },
  },
  // Cline's free bucket (cline-free/*) bills nothing. Without a row the usage is
  // unpriced, and a USD-limited API key fails closed after one request. The paid
  // vendor ids and the stealth/* and :free ids in the same catalog are not listed: they stay unpriced.
  cline: {
    "cline-free/deepseek-v4.1-flash": {
      input: 0,
      output: 0,
      cached: 0,
      reasoning: 0,
      cache_creation: 0,
    },
    "cline-free/mimo-v2.6-flash": {
      input: 0,
      output: 0,
      cached: 0,
      reasoning: 0,
      cache_creation: 0,
    },
    "cline-free/muse-spark-1.3-contributor": {
      input: 0,
      output: 0,
      cached: 0,
      reasoning: 0,
      cache_creation: 0,
    },
  },
  hyperbolic: {
    "openai/gpt-oss-120b": { input: 0, output: 0, cached: 0, reasoning: 0, cache_creation: 0 },
    "gpt-oss-120b": { input: 0, output: 0, cached: 0, reasoning: 0, cache_creation: 0 },
    "Qwen/QwQ-32B": { input: 0, output: 0, cached: 0, reasoning: 0, cache_creation: 0 },
    "deepseek-ai/DeepSeek-R1": { input: 0, output: 0, cached: 0, reasoning: 0, cache_creation: 0 },
    "deepseek-ai/DeepSeek-V3": { input: 0, output: 0, cached: 0, reasoning: 0, cache_creation: 0 },
    "meta-llama/Llama-3.3-70B-Instruct": {
      input: 0,
      output: 0,
      cached: 0,
      reasoning: 0,
      cache_creation: 0,
    },
    "meta-llama/Llama-3.2-3B-Instruct": {
      input: 0,
      output: 0,
      cached: 0,
      reasoning: 0,
      cache_creation: 0,
    },
    "Qwen/Qwen2.5-72B-Instruct": {
      input: 0,
      output: 0,
      cached: 0,
      reasoning: 0,
      cache_creation: 0,
    },
    "Qwen/Qwen2.5-Coder-32B-Instruct": {
      input: 0,
      output: 0,
      cached: 0,
      reasoning: 0,
      cache_creation: 0,
    },
    "NousResearch/Hermes-3-Llama-3.1-70B": {
      input: 0,
      output: 0,
      cached: 0,
      reasoning: 0,
      cache_creation: 0,
    },
  },
};
