import { handleChat } from "@/sse/handlers/chat";
import { generateRequestId } from "@/shared/utils/requestId";
import { resolveIncomingCorrelationId } from "@/shared/utils/correlationPreserve.ts";
import { initTranslators } from "@trouteai/open-sse/translator/index.ts";
import { withInjectionGuard } from "@/middleware/promptInjectionGuard";
import { withChatAdmission } from "@/shared/middleware/withChatAdmission";
import { requireJsonContentType } from "@/shared/middleware/requireJsonContentType";
import { enforceClientApiRouteAuth } from "@/shared/utils/clientApiRouteAuth";
import {
  withEarlyStreamKeepalive,
  ANTHROPIC_PING_FRAME,
} from "@trouteai/open-sse/utils/earlyStreamKeepalive";
import { createStreamDeadlineSignal } from "@trouteai/open-sse/utils/streamDeadlineSignal";
import {
  resolveKeepaliveThreshold,
  resolveStreamFlagKeepaliveThreshold,
} from "@trouteai/open-sse/utils/keepaliveThreshold";
import { bodyRequestsStream } from "@trouteai/open-sse/utils/aiSdkCompat.ts";
import { withAnthropicErrorShape } from "@/shared/utils/anthropicErrorShape";
let initialized = false;

/**
 * Initialize translators once
 */
async function ensureInitialized() {
  if (!initialized) {
    await initTranslators();
    initialized = true;
    console.log("[SSE] Translators initialized for /v1/messages");
  }
}

/**
 * Handle CORS preflight
 */
export async function OPTIONS() {
  return new Response(null, {
    headers: {
      "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
      "Access-Control-Allow-Headers": "*",
    },
  });
}

/**
 * POST /v1/messages - Claude format (auto convert via handleChat)
 *
 * `preParsedBody` is threaded from withInjectionGuard so the body is
 * parsed at most once per request.
 */
async function postHandler(request: any, context: any, preParsedBody: any = null) {
  // Defense-in-depth: the authz proxy (src/proxy.ts) is the primary gate, but
  // its matcher can miss path variants (e.g. uppercase /V1/ aliases), so the
  // handler enforces authentication independently.
  const authRejection = await enforceClientApiRouteAuth(request);
  if (authRejection) return authRejection;

  // Reject non-JSON Content-Type with 415 before touching the body — mirrors OpenAI's
  // reference API and matches /v1/chat/completions.
  const ctRejection = requireJsonContentType(request);
  if (ctRejection) return ctRejection;

  await ensureInitialized();
  // Streaming Anthropic clients (Claude Code, the Anthropic SDK) drop the connection
  // when no bytes arrive while a large prompt is processed before the first token — a
  // big context can exceed the client's stream/first-token watchdog. TRouteAI holds
  // the response until the first useful upstream byte (ensureStreamReadiness), so keep
  // the connection warm with early keepalives during that gap — same wrapper used by
  // /v1/responses. Anthropic clients ignore SSE comments for their watchdog, so
  // emit a real `event: ping` (ANTHROPIC_PING_FRAME).
  // Whether the answer is a stream is decided by the body's `stream` field alone (see
  // resolveStreamFlag). Once the wrapper has sent its first ping, the answer is a 200 for
  // good, so a failure that comes later (a 429 with its retry-after and limit headers, a 402,
  // a 5xx) can only reach the client as an error event. So the short delay is used only when
  // the Accept header names text/event-stream; a client that does not (the SDKs send
  // application/json) gets the long delay of resolveStreamFlagKeepaliveThreshold and keeps
  // the real HTTP status, which programs in front of the gateway act on (for example, moving
  // to another account on a 429). The body parsed here is handed on so it is read once.
  let body = preParsedBody;
  if (body == null) {
    try {
      body = await request
        .clone()
        .json()
        .catch(() => null);
    } catch {
      // body unavailable / non-JSON — handleChat will return its normal validation error
    }
  }
  const accept = String(request.headers?.get?.("accept") || "").toLowerCase();
  const keepaliveThresholdMs = !bodyRequestsStream(body)
    ? null
    : accept.includes("text/event-stream")
      ? resolveKeepaliveThreshold(body?.model)
      : resolveStreamFlagKeepaliveThreshold(body?.model);

  if (keepaliveThresholdMs !== null) {
    // Single id for handler + keepalive bytes + deadline warn (matches the
    // chat/completions convention: caller id preserved, generated when absent).
    const correlationId =
      resolveIncomingCorrelationId(request.headers.get("x-correlation-id")) ?? generateRequestId();
    const { signal: streamSignal, deadlineController } = createStreamDeadlineSignal(request.signal);
    return withEarlyStreamKeepalive(handleChat(request, null, body, correlationId, streamSignal), {
      signal: streamSignal,
      thresholdMs: keepaliveThresholdMs,
      keepaliveFrame: ANTHROPIC_PING_FRAME,
      correlationId,
      extraHeaders: { "X-Correlation-Id": correlationId },
      deadlineController,
    });
  }
  return handleChat(
    request,
    null,
    body,
    resolveIncomingCorrelationId(request.headers.get("x-correlation-id")) ?? undefined
  );
}

// `logger: null` — the guardrail registry re-evaluates this request inside
// handleChat with the pino logger (dedupe).
// The outer admission wrapper still owns the route-level lease. On a stream deadline,
// the synthetic SSE body closes, so its response lifecycle releases that lease while
// handleChat receives the explicit streamSignal and tears provider work down directly.
const admittedPost = withChatAdmission(withInjectionGuard(postHandler, { logger: null }));

// Errors leave this route in the Messages API's own shape ({type: "error", error: {type, ...}}).
// A refused key (401) or a key not allowed this (403) is not cured by asking again:
// `x-should-retry: false` tells the client so (Claude Code otherwise retried it ten times, for
// minutes), as the count-tokens route does. An upstream's own x-should-retry is kept.
export async function POST(request: any, context: any) {
  const response = await withAnthropicErrorShape(await admittedPost(request, context));
  if (
    (response.status !== 401 && response.status !== 403) ||
    response.headers.get("x-should-retry")
  ) {
    return response;
  }
  const headers = new Headers(response.headers);
  headers.set("x-should-retry", "false");
  return new Response(response.body, { status: response.status, headers });
}
