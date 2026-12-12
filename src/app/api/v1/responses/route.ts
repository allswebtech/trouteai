import { z } from "zod";
import { buildClientRawRequest, handleChat } from "@/sse/handlers/chat";
import { maybeQueueQuotaSessionRecovery } from "@/lib/quota/quotaSessionRecovery";
import { logAdmissionRejection } from "@/sse/handlers/admissionRejectionLog";
import { CORS_HEADERS } from "@/shared/utils/cors";
import { createInjectionGuard } from "@/middleware/promptInjectionGuard";
import { resolveResponsesApiModel } from "@/app/api/internal/codex-responses-ws/modelResolution";
import { getModelInfo, getComboForModel } from "@/sse/services/model";
import { generateRequestId } from "@/shared/utils/requestId";
import { enforceClientApiRouteAuth } from "@/shared/utils/clientApiRouteAuth";
import { resolveIncomingCorrelationId } from "@/shared/utils/correlationPreserve.ts";
import {
  admitChatRequest,
  admitChatStructure,
  CHAT_ADMISSION_QUEUE_MAX_MS,
  releaseChatAdmissionAfterHandler,
  releaseChatAdmissionWhenDone,
  resolveSessionId,
} from "@/shared/middleware/chatBodyAdmission";
import { SSE_HEARTBEAT_INTERVAL_MS } from "@trouteai/open-sse/config/constants";
import { bodyRequestsStream } from "@trouteai/open-sse/utils/aiSdkCompat.ts";
import { errorResponse } from "@trouteai/open-sse/utils/error";
import { OPENAI_RESPONSES_ERROR_FRAME } from "@trouteai/open-sse/utils/earlyStreamKeepalive";
import { withRequiredApiKeyKeepalive } from "@/shared/utils/requiredApiKeyTransport";
import { createStreamDeadlineSignal } from "@trouteai/open-sse/utils/streamDeadlineSignal";
import {
  resolveKeepaliveThreshold,
  resolveStreamFlagKeepaliveThreshold,
} from "@trouteai/open-sse/utils/keepaliveThreshold";
import {
  buildKeepaliveResponseId,
  buildResponsesInProgressFrame,
} from "@trouteai/open-sse/utils/responsesKeepaliveFrame";
import {
  isResponsesTransportKeepaliveEnabled,
  RESPONSES_KEEPALIVE_FRAME,
} from "@trouteai/open-sse/utils/sseHeartbeat";

// NOTE: We do NOT call initTranslators() here — the translator registry is
// bootstrapped at module level inside open-sse/translator/index.ts when it
// is first imported. Calling it again from a Next.js Route Handler caused a
// "the worker has exited" uncaughtException crash on Codex CLI requests
// because the dynamic import runs in a Next.js server worker context where
// certain Node APIs used by the translator bootstrap are not available.
// The translators are always initialized via the open-sse side (chatCore),
// so /v1/responses just delegates to handleChat which handles everything.

// `logger: null` — the guardrail registry re-evaluates this request inside
// handleChat with the pino logger (dedupe).
const injectionGuard = createInjectionGuard({ logger: null });

export async function OPTIONS() {
  return new Response(null, {
    headers: {
      "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
      "Access-Control-Allow-Headers": "*",
    },
  });
}

/**
 * Rewrite a bare ChatGPT-style model id to the codex/ prefix when the model
 * resolves to a codex provider. This fixes the Codex CLI WS→HTTP fallback path:
 * the CLI sends bare "gpt-5.5" over HTTP after WS closes (1008 Policy), and
 * without this rewrite TRouteAI routes it to openrouter instead of codex.
 *
 * Accepts an optional `preParsedBody` so the route-level admission and injection
 * checks can parse once and avoid re-cloning the request on the hot path.
 *
 * Safe: only rewrites when codex/model is genuinely registered; all other models
 * pass through unchanged. Errors are caught and the original request + body are returned.
 */
export async function withCodexPreferredModel(
  request: Request,
  preParsedBody: any = null
): Promise<{ request: Request; body: any; clientBody?: any }> {
  try {
    const body =
      preParsedBody ??
      (await request
        .clone()
        .json()
        .catch(() => null));
    if (!body || typeof body !== "object" || typeof body.model !== "string") {
      return { request, body };
    }
    const { model, changed } = await resolveResponsesApiModel(
      body.model,
      getModelInfo,
      async (name) => !!(await getComboForModel(name))
    );
    if (!changed) return { request, body };

    const rewrittenBody = { ...body, model };
    return {
      request: new Request(request.url, {
        method: request.method,
        headers: request.headers,
        body: JSON.stringify(rewrittenBody),
        signal: request.signal,
      }),
      body: rewrittenBody,
      // the body as the client sent it: the answer is reported and echoed under that name
      clientBody: body,
    };
  } catch {
    return { request, body: preParsedBody };
  }
}

/**
 * POST /v1/responses - OpenAI Responses API format
 * Handled by the unified chat handler (openai-responses format auto-detected).
 */
// per-request complete frame (stable id, request-time created_at, request model).
export function buildRequestKeepaliveFrame(body: { model?: unknown } | null | undefined) {
  if (isResponsesTransportKeepaliveEnabled()) return RESPONSES_KEEPALIVE_FRAME;
  const model = body?.model;
  return buildResponsesInProgressFrame({
    id: buildKeepaliveResponseId(),
    model: typeof model === "string" ? model : undefined,
  });
}

async function postHandler(request: any) {
  // Defense-in-depth: the authz proxy (src/proxy.ts) is the primary gate, but
  // its matcher can miss path variants (e.g. uppercase /V1/ aliases), so the
  // handler enforces authentication independently.
  const authRejection = await enforceClientApiRouteAuth(request);
  if (authRejection) return authRejection;

  // Keep the framework Request untouched until the route has parsed enough state
  // to know this is a streaming response. Deadline lifecycle belongs to that branch.
  const sessionId = resolveSessionId(request);
  const admissionResult = await admitChatRequest(request, {
    sessionId,
    queueMs: CHAT_ADMISSION_QUEUE_MAX_MS,
  });
  if (admissionResult.admit === false) {
    void logAdmissionRejection(admissionResult.response, {
      path: new URL(request.url).pathname,
      model: "-",
      requestBody: null,
      apiKeyId: null,
      apiKeyName: null,
      correlationId: resolveIncomingCorrelationId(request.headers.get("x-correlation-id")),
    });
    return admissionResult.response;
  }

  const admission = admissionResult;
  request = admission.request;
  const finishAdmission = (response: Response) =>
    releaseChatAdmissionWhenDone(response, admission.lease, { signal: request.signal });

  try {
    let parsedBody;
    try {
      parsedBody = await request.json();
    } catch {
      return finishAdmission(errorResponse(400, "Invalid JSON body"));
    }
    const parsed = z.object({}).passthrough().safeParse(parsedBody);
    if (!parsed.success || Array.isArray(parsed.data)) {
      return finishAdmission(errorResponse(400, "Request body must be a JSON object"));
    }
    parsedBody = parsed.data;

    const structuralAdmission = await admitChatStructure(parsedBody, admission.lease, {
      sessionId,
      queueMs: CHAT_ADMISSION_QUEUE_MAX_MS,
      signal: request.signal,
    });
    if (structuralAdmission.admit === false) {
      void logAdmissionRejection(structuralAdmission.response, {
        path: new URL(request.url).pathname,
        model: typeof parsedBody?.model === "string" && parsedBody.model ? parsedBody.model : "-",
        requestBody: parsedBody ?? null,
        apiKeyId: null,
        apiKeyName: null,
        correlationId: resolveIncomingCorrelationId(request.headers.get("x-correlation-id")),
      });
      admission.lease?.release();
      return finishAdmission(structuralAdmission.response);
    }
    admission.lease = structuralAdmission.lease;

    let guardResult;
    try {
      guardResult = injectionGuard(parsedBody);
    } catch (error) {
      console.error("[SECURITY] Injection guard error:", error);
      return finishAdmission(
        new Response(JSON.stringify({ error: "Security check failed" }), {
          status: 500,
          headers: { "Content-Type": "application/json" },
        })
      );
    }

    const { blocked, result } = guardResult;
    if (blocked) {
      return finishAdmission(
        new Response(
          JSON.stringify({
            error: {
              message: "Request blocked: potential prompt injection detected",
              type: "injection_detected",
              code: "SECURITY_001",
              detections: result.detections.length,
            },
          }),
          { status: 400, headers: { ...CORS_HEADERS, "Content-Type": "application/json" } }
        )
      );
    }
    if (result.flagged) {
      try {
        request.headers.set("X-Injection-Flagged", "true");
        request.headers.set("X-Injection-Detections", String(result.detections.length));
      } catch {
        // Detection already ran; metadata propagation is best-effort.
      }
    }

    // Codex CLI (wire_api="responses") consumes this endpoint over SSE and its reqwest
    // client drops the connection if no bytes arrive within ~5s. Keep the connection
    // warm with transport comments plus sparse parser-visible events while the upstream
    // produces its first token. RESPONSES_TRANSPORT_KEEPALIVE_ENABLED sends only bytes.
    // Only a stream request gets the keepalive wrapper, and the short delay only when the
    // Accept header names text/event-stream: once the wrapper has sent its first frame the
    // answer is a 200 for good, so a client that does not ask for an event stream keeps the
    // real HTTP status of a failure in the usual time (resolveStreamFlagKeepaliveThreshold).
    const {
      request: resolved,
      body: resolvedBody,
      clientBody,
    } = await withCodexPreferredModel(request, parsedBody);
    const accept = String(request.headers?.get?.("accept") || "").toLowerCase();
    const correlationId =
      resolveIncomingCorrelationId(request.headers.get("x-correlation-id")) ??
      resolveIncomingCorrelationId(request.headers.get("x-request-id")) ??
      generateRequestId();
    const thresholdMs = !bodyRequestsStream(resolvedBody)
      ? null
      : accept.includes("text/event-stream")
        ? resolveKeepaliveThreshold(resolvedBody?.model)
        : resolveStreamFlagKeepaliveThreshold(resolvedBody?.model);
    if (thresholdMs !== null) {
      const { signal: streamSignal, deadlineController } = createStreamDeadlineSignal(
        request.signal
      );
      // The answer is reported and echoed under the name the client sent (a preferred
      // Codex model may have replaced it).
      const clientRawRequest = clientBody
        ? () => buildClientRawRequest(request, clientBody, streamSignal)
        : null;
      const keepaliveFrame = buildRequestKeepaliveFrame(resolvedBody);
      const dispatch = () =>
        releaseChatAdmissionAfterHandler(
          handleChat(resolved, clientRawRequest, resolvedBody, correlationId, streamSignal),
          admission.lease,
          { signal: streamSignal }
        );
      return await withRequiredApiKeyKeepalive(dispatch, {
        signal: streamSignal,
        thresholdMs,
        startupFrame: keepaliveFrame,
        applicationKeepalive: {
          frame: keepaliveFrame,
          intervalMs: SSE_HEARTBEAT_INTERVAL_MS,
        },
        errorFrame: OPENAI_RESPONSES_ERROR_FRAME,
        extraHeaders: { "X-Correlation-Id": correlationId },
        correlationId,
        deadlineController,
      });
    }

    const handlerResponse = await handleChat(
      resolved,
      clientBody ? () => buildClientRawRequest(request, clientBody) : null,
      resolvedBody,
      correlationId
    );
    const recoveryResponse = await maybeQueueQuotaSessionRecovery({
      request: resolved,
      body: resolvedBody,
      response: handlerResponse,
      endpoint: "responses",
    });
    return finishAdmission(recoveryResponse);
  } catch (error) {
    admission.lease?.release();
    throw error;
  }
}

export const POST = postHandler;
