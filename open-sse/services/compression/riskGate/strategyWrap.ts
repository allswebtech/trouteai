import type { CompressionResult } from "../types.ts";
import type { CompressionConfig } from "../types.ts";
import {
  applyRiskMask,
  isResponsesInputBody,
  isResponsesTextPart,
  responsesTextField,
  restoreRiskBlocks,
} from "./riskGateStep.ts";
import type { RiskGateConfig } from "./riskGate.ts";

/** Resolve the effective risk-gate config (explicit option wins over config); enabled-gated. */
export function resolveRiskGate(options?: {
  riskGate?: RiskGateConfig;
  config?: CompressionConfig;
}): RiskGateConfig | undefined {
  const rg = options?.riskGate ?? options?.config?.riskGate;
  return rg?.enabled ? rg : undefined;
}

/**
 * The message texts the mask writes placeholders into (string content, text parts, and the
 * text inside Claude `tool_result` blocks).
 */
function maskedTexts(body: Record<string, unknown>): string {
  const messages = body.messages;
  if (isResponsesInputBody(body)) {
    const texts: string[] = [];
    const collect = (content: unknown) => {
      if (typeof content === "string") texts.push(content);
      if (Array.isArray(content)) {
        for (const part of content) if (isResponsesTextPart(part)) texts.push(part.text);
      }
    };
    if (!Array.isArray(body.input)) collect(body.input);
    else {
      for (const item of body.input) {
        if (!item || typeof item !== "object" || Array.isArray(item)) continue;
        const field = responsesTextField(item as Record<string, unknown>);
        if (field) collect((item as Record<string, unknown>)[field]);
      }
    }
    return texts.join("\n");
  }
  if (!Array.isArray(messages)) return "";
  const texts: string[] = [];
  const collect = (content: unknown) => {
    if (typeof content === "string") texts.push(content);
    if (!Array.isArray(content)) return;
    for (const part of content as Array<{ type?: string; text?: unknown; content?: unknown }>) {
      if (part && part.type === "text" && typeof part.text === "string") texts.push(part.text);
      if (part && part.type === "tool_result") collect(part.content);
    }
  };
  for (const msg of messages) collect((msg as { content?: unknown } | null)?.content);
  return texts.join("\n");
}

function attach(
  body: Record<string, unknown>,
  result: CompressionResult,
  mask: ReturnType<typeof applyRiskMask>
): CompressionResult {
  if (mask.blocks.length) {
    // An engine that cut or rewrote a shielded span (a truncated tool result, dropped log
    // lines) would send the request without it. Keep the uncompressed body instead.
    const texts = maskedTexts(result.body);
    const lost = mask.blocks.filter((block) => !texts.includes(block.placeholder)).length;
    if (lost > 0) {
      const stats = result.stats
        ? {
            ...result.stats,
            compressedTokens: result.stats.originalTokens,
            savingsPercent: 0,
            fallbackApplied: true,
            validationWarnings: [
              ...(result.stats.validationWarnings ?? []),
              `risk-gate: ${lost} shielded span(s) did not survive compression; original kept`,
            ],
            riskGate: mask.stats,
          }
        : null;
      return { body, compressed: false, stats };
    }
    result.body = restoreRiskBlocks(result.body, mask.blocks);
  }
  if (result.stats) result.stats.riskGate = mask.stats;
  return result;
}

/** Outer mask→run→restore wrapper for a sync compression entry point. Byte-identical when gate absent. */
export function withRiskGate(
  body: Record<string, unknown>,
  riskGate: RiskGateConfig | undefined,
  run: (b: Record<string, unknown>) => CompressionResult
): CompressionResult {
  if (!riskGate) return run(body);
  const mask = applyRiskMask(body, riskGate);
  return attach(body, run(mask.maskedBody), mask);
}

/** Async variant of withRiskGate. */
export async function withRiskGateAsync(
  body: Record<string, unknown>,
  riskGate: RiskGateConfig | undefined,
  run: (b: Record<string, unknown>) => Promise<CompressionResult>
): Promise<CompressionResult> {
  if (!riskGate) return run(body);
  const mask = applyRiskMask(body, riskGate);
  return attach(body, await run(mask.maskedBody), mask);
}
