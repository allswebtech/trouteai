import { cacheReasoningFromAssistantMessage } from "../../services/reasoningCache.ts";
import { FORMATS } from "../../translator/formats.ts";
import { needsTranslation } from "../../translator/index.ts";
import { extractToolSchemaMap } from "../../translator/response/openai-responses/toolSchemas.ts";
import { translateNonStreamingResponse } from "../responseTranslator.ts";
import { plainTurnReasoningHistory } from "./reasoningReplayWrite.ts";

interface StreamReasoningCaptureInput {
  streamResponseBody: unknown;
  clientResponseFormat: string;
  responseToolNameMap: Map<string, string> | null;
  providerRequestBody: unknown;
  translatedBody: unknown;
  reasoningReplayHistory: unknown[] | null | undefined;
  provider: string;
  model: string;
  reasoningCacheScope: string | null | undefined;
}

/** Best-effort reasoning capture after a successful stream; never changes the client response. */
export function captureStreamReasoningForReplay(input: StreamReasoningCaptureInput): void {
  try {
    const streamBody = input.streamResponseBody as Record<string, unknown>;
    const cacheStreamBody = Array.isArray(streamBody.choices)
      ? streamBody
      : needsTranslation(input.clientResponseFormat, FORMATS.OPENAI)
        ? (translateNonStreamingResponse(
            streamBody,
            input.clientResponseFormat,
            FORMATS.OPENAI,
            input.responseToolNameMap,
            extractToolSchemaMap(input.providerRequestBody)
          ) as Record<string, unknown>)
        : streamBody;
    const choices = cacheStreamBody.choices as { message?: Record<string, unknown> }[] | undefined;
    const msg = choices?.[0]?.message;
    // Responses bodies carry `input`; use the pivot transcript for the read-side key.
    const historyMessages =
      (input.translatedBody as { messages?: unknown[] } | null | undefined)?.messages ??
      input.reasoningReplayHistory;
    // Tool-call entries are written for every provider (the Claude-format replay of other
    // providers reads them by call id); a plain turn only where it can be read back.
    cacheReasoningFromAssistantMessage(msg, input.provider, input.model, {
      scope: input.reasoningCacheScope,
      historyMessages: plainTurnReasoningHistory(msg, input.provider, input.model, () =>
        Array.isArray(historyMessages) ? historyMessages : []
      ),
    });
  } catch {
    // Cache capture is non-critical — never block the stream.
  }
}
