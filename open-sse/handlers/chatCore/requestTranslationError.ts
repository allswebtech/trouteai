/**
 * chatCore request-translation failure handling (chatCore god-file decomposition, slice 2).
 *
 * Extracted byte-identically from the catch around handleChatCore's request translation: run the
 * plugin onError hook (fail-open, sanitized debug log), derive a 4xx/5xx status, message and error
 * type from the thrown value — defensively, since hostile thrown values may expose Symbols or
 * throwing accessors — build the translation-failure result (translationFailure.ts) and log it.
 * The handler keeps the pending-request finalization and the early return.
 */

import { HTTP_STATUS } from "../../config/constants.ts";
import { sanitizeErrorMessage } from "../../utils/error.ts";
import { createTranslationFailureResult } from "./translationFailure.ts";

type LoggerLike =
  { debug?: (...args: unknown[]) => void; warn?: (...args: unknown[]) => void } | null | undefined;

type ThrownLike = {
  statusCode?: unknown;
  message?: unknown;
  errorType?: unknown;
  details?: { error_code?: unknown } | null;
} | null;

export async function buildRequestTranslationErrorResult({
  error,
  traceId,
  body,
  model,
  provider,
  apiKeyInfo,
  log,
}: {
  error: unknown;
  traceId: string;
  body: unknown;
  model: string;
  provider: string;
  apiKeyInfo: unknown;
  log?: LoggerLike;
}): Promise<ReturnType<typeof createTranslationFailureResult> & { requestFault: true }> {
  // ── Plugin onError hook ──
  try {
    const { runOnError } = await import("@/lib/plugins/hooks");
    await runOnError(
      { requestId: traceId, body, model, provider, apiKeyInfo, metadata: {} },
      error instanceof Error ? error : new Error(String(error))
    );
  } catch (pluginErr) {
    const pluginErrorMessage = sanitizeErrorMessage(pluginErr) || "Plugin onError hook failed";
    log?.debug?.("PLUGIN", `onError hook error (non-fatal): ${pluginErrorMessage}`);
  }

  // Nothing has been sent upstream: the fault is the request's (a model name the translator
  // does not take, a body it cannot read), never the account's. The client gets a 4xx with the
  // reason, and `requestFault` tells the caller not to mark, cool or lock the account and not to
  // try the request on another one.
  const thrown = error as ThrownLike;
  let parsedStatus = Number.NaN;
  try {
    parsedStatus = Number(thrown?.statusCode);
  } catch {
    // Hostile thrown values may expose Symbols or throwing status accessors.
  }
  const statusCode =
    Number.isInteger(parsedStatus) && parsedStatus >= 400 && parsedStatus <= 499
      ? parsedStatus
      : HTTP_STATUS.BAD_REQUEST;
  let rawMessage = "";
  try {
    const candidate = thrown?.message;
    rawMessage =
      (typeof candidate === "string" ? candidate : sanitizeErrorMessage(candidate)) || "";
  } catch {
    // Hostile thrown values may expose throwing property accessors.
  }
  if (!rawMessage) {
    try {
      rawMessage = sanitizeErrorMessage(String(error)) || "";
    } catch {
      // A Symbol or a throwing toString: keep the generic wording.
    }
  }
  let errorType: string | null = null;
  try {
    const candidate = thrown?.errorType;
    errorType = typeof candidate === "string" ? candidate : null;
  } catch {
    // Hostile thrown values may expose throwing classification accessors.
  }
  const typed = errorType !== null;
  // The client reads the first line only, with no source path or secret.
  const message =
    sanitizeErrorMessage(
      typed
        ? rawMessage || "Invalid request"
        : `TRouteAI could not prepare this request for ${provider || "the provider"}: ${rawMessage || "invalid request"}`
    ) || "Invalid request";
  let detailCode: string | null = null;
  try {
    const candidate = thrown?.details?.error_code;
    detailCode = typeof candidate === "string" ? candidate : null;
  } catch {
    // Hostile thrown values may expose throwing detail accessors.
  }
  const result = createTranslationFailureResult(
    statusCode,
    message,
    errorType ?? "invalid_request_error",
    detailCode
  );
  log?.warn?.("TRANSLATE", `Request translation failed: ${result.error}`);
  return { ...result, requestFault: true };
}
