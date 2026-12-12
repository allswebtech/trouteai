/**
 * chatCore final input/output token-budget gate (chatCore god-file decomposition, slice 2).
 *
 * Extracted byte-identically from handleChatCore, after every compression pass: run
 * enforceOutputTokenBudget against the concrete target (the context window is bypassed when
 * context-window checks are disabled; the input-token gate arrives already resolved as
 * `effectiveInputCap`), and either reject an over-budget prompt (warn-logged message; the handler
 * finalizes the pending request and returns the 400 `context_length_exceeded` result) or log any
 * adjusted output-token fields and hand back the budgeted body. The model output cap is resolved
 * by the handler (src/lib/modelCapabilities) and passed in, so this engine leaf takes no new
 * open-sse → src import edge.
 */

import { DEFAULT_MAX_TOKENS } from "../../config/constants.ts";
import { FORMATS } from "../../translator/formats.ts";
import {
  inputPlusMaxTokensMessage,
  isClearlyOverContextLimit,
  MIN_OUTPUT_ROOM_TOKENS,
  promptTooLongMessage,
} from "../../utils/contextOverflowError.ts";
import { enforceOutputTokenBudget } from "./outputTokenBudget.ts";

type LoggerLike =
  { info?: (...args: unknown[]) => void; warn?: (...args: unknown[]) => void } | null | undefined;

type RejectedBudget = {
  estimatedInputTokens: number;
  contextLimit: number;
  maxInputTokens?: number;
};

function rejectionMessage(
  budget: RejectedBudget,
  provider: string,
  effectiveModel: string
): string {
  const exceededInputCap = budget.maxInputTokens !== undefined;
  return (
    `Input exceeds ${exceededInputCap ? "maximum input tokens" : "context window"} for ${provider}/${effectiveModel}: ` +
    `estimated ${budget.estimatedInputTokens} input tokens, ${exceededInputCap ? `max input ${budget.maxInputTokens}` : `limit ${budget.contextLimit}`}. ` +
    `Reduce the prompt or route to a model with a larger ${exceededInputCap ? "input limit" : "context window"}.`
  );
}

function claudeOverflowMessage(budget: RejectedBudget): string {
  return `prompt is too long: ${budget.estimatedInputTokens} tokens > ${budget.maxInputTokens ?? budget.contextLimit} maximum`;
}

export function enforceFinalOutputTokenBudget({
  body,
  finalEstimatedInputTokens,
  finalContextLimit,
  contextWindowChecksDisabled,
  modelOutputCap,
  effectiveInputCap,
  provider,
  effectiveModel,
  sourceFormat,
  targetFormat,
  log,
}: {
  body: Record<string, unknown>;
  finalEstimatedInputTokens: number;
  /** null: the window is an unsourced placeholder, so only `effectiveInputCap` can reject. */
  finalContextLimit: number | null;
  contextWindowChecksDisabled: boolean;
  modelOutputCap: number | null;
  effectiveInputCap: number | null;
  provider: string;
  effectiveModel: string;
  sourceFormat: string;
  targetFormat: string;
  log?: LoggerLike;
}):
  | { ok: false; message: string }
  | { ok: true; body: Record<string, unknown>; availableOutputTokens: number } {
  // Over the window, every client gets Anthropic's wording: Claude Code compacts on it and reads
  // both counts from it, and other clients recover from it too. Over an input cap, only a Claude
  // client gets that wording.
  const refuse = (message: string) => {
    log?.warn?.("CONTEXT", `${provider}/${effectiveModel}: ${message} (estimated)`);
    return { ok: false as const, message };
  };
  const reject = (budget: RejectedBudget) => {
    if (budget.maxInputTokens === undefined) {
      return refuse(promptTooLongMessage(budget.estimatedInputTokens, budget.contextLimit));
    }
    const message = rejectionMessage(budget, provider, effectiveModel);
    return refuse(sourceFormat === FORMATS.CLAUDE ? claudeOverflowMessage(budget) : message);
  };
  const defaultOutputTokens =
    targetFormat === FORMATS.CLAUDE && sourceFormat !== FORMATS.CLAUDE ? DEFAULT_MAX_TOKENS : 0;
  const contextLimit =
    !contextWindowChecksDisabled && finalContextLimit != null
      ? finalContextLimit
      : Number.MAX_SAFE_INTEGER;
  const windowKnown = contextLimit !== Number.MAX_SAFE_INTEGER;
  // The estimate is characters / 4, so only a request clearly over the window is refused here;
  // anything closer goes to the provider, whose answer is exact (and whose overflow error is
  // reworded for the client, utils/contextOverflowError.ts).
  if (windowKnown && isClearlyOverContextLimit(finalEstimatedInputTokens, contextLimit)) {
    return reject({ estimatedInputTokens: finalEstimatedInputTokens, contextLimit });
  }
  // An input cap is compared with the same estimate, so it gets the same tolerance: a request at
  // 104% of a window set by a context override (the input cap of a direct call) is the provider's
  // to decide.
  if (
    effectiveInputCap != null &&
    isClearlyOverContextLimit(finalEstimatedInputTokens, effectiveInputCap)
  ) {
    return reject({
      estimatedInputTokens: finalEstimatedInputTokens,
      contextLimit,
      maxInputTokens: effectiveInputCap,
    });
  }
  // Output fields are clamped so input + output fits the window by the estimate, but never below
  // MIN_OUTPUT_ROOM_TOKENS: an over-estimate must not cut a reply short, and a provider that
  // really has no room says so in words the client recovers from.
  // The estimate the clamp works with: never past the window less the room kept for output, nor
  // past the input cap (a request inside the tolerance above is not refused there again).
  const budgetInputTokens = Math.min(
    windowKnown
      ? Math.min(finalEstimatedInputTokens, Math.max(0, contextLimit - MIN_OUTPUT_ROOM_TOKENS))
      : finalEstimatedInputTokens,
    effectiveInputCap ?? Number.MAX_SAFE_INTEGER
  );
  const outputBudget = enforceOutputTokenBudget(
    body as Record<string, unknown>,
    budgetInputTokens,
    contextLimit,
    defaultOutputTokens,
    modelOutputCap,
    effectiveInputCap
  );
  if (outputBudget.ok === false) {
    // Without an output field: the default output a Claude target needs does not fit.
    if (outputBudget.maxInputTokens == null) {
      return refuse(
        inputPlusMaxTokensMessage(
          finalEstimatedInputTokens,
          defaultOutputTokens,
          outputBudget.contextLimit
        )
      );
    }
    return reject({
      estimatedInputTokens: finalEstimatedInputTokens,
      contextLimit: outputBudget.contextLimit,
      ...(outputBudget.maxInputTokens != null
        ? { maxInputTokens: outputBudget.maxInputTokens }
        : {}),
    });
  }
  if (outputBudget.adjustedFields.length > 0) {
    // A field can also be adjusted by *removal* (invalid/non-positive value), which
    // the cap did not cause — so state the ceiling in effect rather than claiming
    // the cap drove this particular adjustment.
    const modelCapIsBinding =
      modelOutputCap != null && modelOutputCap < outputBudget.availableOutputTokens;
    log?.info?.(
      "CONTEXT",
      `Adjusted invalid or oversized output token fields (${outputBudget.adjustedFields.join(", ")}); ` +
        `${outputBudget.availableOutputTokens} tokens remain for output` +
        (modelCapIsBinding
          ? ` (output ceiling in effect: ${modelOutputCap}, ${provider}/${effectiveModel}'s own cap)`
          : "")
    );
  }
  return {
    ok: true,
    body: outputBudget.body,
    availableOutputTokens: outputBudget.availableOutputTokens,
  };
}
