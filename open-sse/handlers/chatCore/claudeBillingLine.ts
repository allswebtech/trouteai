/**
 * Claude Code puts a per-turn `x-anthropic-billing-header: ...` line at the top of its own
 * system prompt. Anthropic reads it; a non-Anthropic host that speaks the Messages API
 * (MiniMax, Kimi, DeepSeek, GLM, ...) cannot use it, and because it changes every turn it
 * breaks that host's prompt-cache prefix. The Claude-to-Claude passthrough forwards the
 * client's body as is, so the line is dropped there for such hosts.
 *
 * Anthropic-shape means provider claude / anthropic / anthropic-compatible-*, or a model name
 * with "claude" in it (a host that proxies real Claude under another provider id keeps it).
 */

const BILLING_LINE = /^x-anthropic-billing-header:[^\n]*(?:\r?\n)?/i;

function isAnthropicShapeHost(provider: string | null | undefined): boolean {
  if (typeof provider !== "string") return false;
  return (
    provider === "claude" ||
    provider === "anthropic" ||
    provider.startsWith("anthropic-compatible-")
  );
}

/** True when the client's billing line must not reach this provider and model. */
export function shouldDropBillingLine(
  provider: string | null | undefined,
  model: string | null | undefined
): boolean {
  return !isAnthropicShapeHost(provider) && !/claude/i.test(typeof model === "string" ? model : "");
}

/**
 * Remove the billing line from `body.system`. Replaces the system value and never mutates the
 * client's array or blocks: a combo replays the same body on its next step.
 */
export function dropBillingLine(body: Record<string, unknown>): void {
  const { system } = body;
  if (typeof system === "string") {
    if (!BILLING_LINE.test(system)) return;
    const text = system.replace(BILLING_LINE, "");
    if (text) body.system = text;
    else delete body.system;
  } else if (Array.isArray(system)) {
    if (!system.some((block) => typeof block?.text === "string" && BILLING_LINE.test(block.text))) {
      return;
    }
    body.system = system.flatMap((block) => {
      const text = block?.text;
      if (typeof text !== "string" || !BILLING_LINE.test(text)) return [block];
      const rest = text.replace(BILLING_LINE, "");
      return rest ? [{ ...block, text: rest }] : [];
    });
  }
}
