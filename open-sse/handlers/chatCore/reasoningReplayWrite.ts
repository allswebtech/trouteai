import { requiresAuthenticReasoningContent } from "../../utils/reasoningContentInjector.ts";

/**
 * Whether the reasoning of an assistant turn WITHOUT a tool call can ever be read back.
 *
 * The replay pass in the translator fills such a turn only for targets that want reasoning back
 * on plain turns too (DeepSeek, Xiaomi MiMo, and the Moonshot models that take only their own
 * reasoning; the same rule as the translator's isReasoningOnlyReplayTarget), and never for Kimi
 * Coding. For every other provider (Kiro, Claude, Gemini, ...) a plain-turn entry is never read,
 * so writing it would only cost a memory entry and a synchronous database write per answer, and
 * keep the user's reasoning text stored for nothing. Tool-call entries are not gated here: the
 * Claude-format replay of other providers reads them by tool_use id.
 */
export function canReadBackPlainTurnReasoning(provider: unknown, model: unknown): boolean {
  const normalizedProvider = String(provider ?? "")
    .trim()
    .toLowerCase();
  if (normalizedProvider === "kimi-coding" || normalizedProvider === "kimi-coding-apikey") {
    return false;
  }
  const normalizedModel = String(model ?? "")
    .trim()
    .toLowerCase();
  return (
    normalizedProvider === "deepseek" ||
    /(^|\/)deepseek/.test(normalizedModel) ||
    normalizedProvider === "xiaomi-mimo" ||
    /(^|\/)mimo/.test(normalizedModel) ||
    requiresAuthenticReasoningContent(normalizedProvider, normalizedModel)
  );
}

/**
 * The transcript a plain-turn reasoning write is keyed on, or undefined when the answer has a tool
 * call (keyed by call id, no transcript needed) or its plain-turn entry could never be read back.
 * Without a transcript the reasoning cache writes nothing for a plain turn.
 */
export function plainTurnReasoningHistory(
  message: unknown,
  provider: unknown,
  model: unknown,
  history: () => unknown[]
): unknown[] | undefined {
  const toolCalls = (message as { tool_calls?: unknown } | null | undefined)?.tool_calls;
  if (Array.isArray(toolCalls) && toolCalls.length > 0) return undefined;
  if (!canReadBackPlainTurnReasoning(provider, model)) return undefined;
  return history();
}
