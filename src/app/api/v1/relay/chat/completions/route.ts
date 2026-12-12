/**
 * POST /api/v1/relay/chat/completions
 *
 * Serverless Relay Proxy endpoint.
 * Authenticates via relay token, applies rate limits, then proxies
 * to the internal TRouteAI chat completions pipeline.
 */

import { CORS_HEADERS, handleCorsOptions } from "@/shared/utils/cors";
import { handleChat } from "@/sse/handlers/chat";
import { withChatAdmission } from "@/shared/middleware/withChatAdmission";
import { createInjectionGuard } from "@/middleware/promptInjectionGuard";
import { getRelayTokenByHash, checkRateLimit, recordRelayUsage } from "@/lib/db/relayProxies";
import { buildErrorBody } from "@trouteai/open-sse/utils/error";
import {
  checkIpRateLimit,
  extractToken,
  getClientIp,
  hashToken,
  sanitizeForensicHeader,
} from "./relaySecurity";

const JSON_CORS_HEADERS = { ...CORS_HEADERS, "Content-Type": "application/json" } as const;

// `logger: null`: handleChat re-evaluates the request through the guardrail registry with
// its own logger, so this guard does not log the same block twice.
const injectionGuard = createInjectionGuard({ logger: null });

// The relay credential is checked here; it is not an API key and is not passed on.
const RELAY_CREDENTIAL_HEADERS = ["authorization", "x-relay-token"] as const;

type RelayUsage = Parameters<typeof recordRelayUsage>[1];

/** Usage rows are best effort: a failed write never fails or changes the answer. */
function recordUsageSafe(tokenId: string, usage: RelayUsage) {
  try {
    recordRelayUsage(tokenId, usage);
  } catch {
    /* usage is bookkeeping only */
  }
}

function jsonError(status: number, message: string, headers: Record<string, string> = {}) {
  return new Response(JSON.stringify(buildErrorBody(status, message)), {
    status,
    headers: { ...JSON_CORS_HEADERS, ...headers },
  });
}

/**
 * The token's model patterns, or null when the stored value is not a list of strings (then
 * no model is allowed: a broken restriction never opens the token to every model).
 */
function readAllowedModels(raw: string): string[] | null {
  try {
    const parsed: unknown = JSON.parse(raw);
    return Array.isArray(parsed) && parsed.every((p) => typeof p === "string") ? parsed : null;
  } catch {
    return null;
  }
}

function isModelAllowed(patterns: string[], model: string): boolean {
  if (patterns.length === 0 || patterns.includes("*")) return true;
  return patterns.some(
    (p) => model === p || (p.endsWith("*") && model.startsWith(p.slice(0, -1)))
  );
}

export async function OPTIONS() {
  return handleCorsOptions();
}

async function postHandler(request: Request) {
  const startTime = Date.now();
  const { forensic: clientIp, throttleKey } = getClientIp(request);
  const userAgent = sanitizeForensicHeader(request.headers.get("user-agent"));
  const requestId = request.headers.get("x-request-id") || undefined;

  try {
    // 1. Authenticate
    const rawToken = extractToken(request);
    if (!rawToken) return jsonError(401, "Missing relay token");

    // Unknown tokens are not recorded: relay usage rows belong to an existing token.
    const token = getRelayTokenByHash(hashToken(rawToken));
    if (!token) return jsonError(401, "Invalid relay token");

    if (token.expiresAt && Math.floor(Date.now() / 1000) > token.expiresAt) {
      return jsonError(401, "Relay token expired");
    }

    // 2a. Per-(token, client) gate: bounds the blast radius of a leaked token.
    const ipCheck = checkIpRateLimit(token.id, throttleKey);
    if (!ipCheck.allowed) {
      recordUsageSafe(token.id, {
        requestId,
        status: "rate_limited",
        statusCode: 429,
        latencyMs: Date.now() - startTime,
        clientIp,
        userAgent,
      });
      return jsonError(429, "Per-IP rate limit exceeded", {
        "Retry-After": String(ipCheck.resetIn),
        "X-RateLimit-Scope": "ip",
      });
    }

    // 2b. Per-token limits (minute and day)
    const rateCheck = checkRateLimit(token.id, token);
    if (!rateCheck.allowed) {
      recordUsageSafe(token.id, {
        requestId,
        status: "rate_limited",
        statusCode: 429,
        latencyMs: Date.now() - startTime,
        clientIp,
        userAgent,
      });
      return jsonError(429, "Rate limit exceeded", {
        "Retry-After": String(rateCheck.resetIn),
        "X-RateLimit-Remaining": "0",
      });
    }

    // 3. Read the body once, on a clone; the original goes on to the chat handler.
    const parsedBody: unknown = await request
      .clone()
      .json()
      .catch(() => null);

    if (parsedBody) {
      // Prompt injection guard (same as the main endpoint). A failing guard does not block.
      let blocked = false;
      let detections = 0;
      try {
        const verdict = injectionGuard(parsedBody);
        blocked = verdict.blocked;
        detections = verdict.result.detections.length;
      } catch {
        blocked = false;
      }
      if (blocked) {
        recordUsageSafe(token.id, {
          requestId,
          status: "error",
          statusCode: 400,
          latencyMs: Date.now() - startTime,
          clientIp,
          userAgent,
        });
        const injectionBody = buildErrorBody(
          400,
          "Request blocked: potential prompt injection detected"
        );
        return new Response(JSON.stringify({ ...injectionBody, detections }), {
          status: 400,
          headers: JSON_CORS_HEADERS,
        });
      }
    }

    // Allowed models: checked whenever the token restricts them, fail-closed.
    const allowedModels = readAllowedModels(token.allowedModels);
    if (allowedModels === null || (allowedModels.length > 0 && !allowedModels.includes("*"))) {
      const rawModel = (parsedBody as { model?: unknown } | null)?.model;
      const model = typeof rawModel === "string" ? rawModel : "";
      if (allowedModels === null || !isModelAllowed(allowedModels, model)) {
        // buildErrorBody sanitizes the echoed model string.
        return jsonError(403, `Model "${model}" not allowed by this relay token`);
      }
    }

    // 4. Proxy to the internal handler, without the relay credential.
    const forwarded = new Request(
      request.url.replace("/relay/chat/completions", "/chat/completions"),
      request
    );
    for (const name of RELAY_CREDENTIAL_HEADERS) forwarded.headers.delete(name);
    const response = await handleChat(forwarded);

    // 5. Record usage
    recordUsageSafe(token.id, {
      requestId,
      status: response.status < 500 ? "success" : "error",
      statusCode: response.status,
      latencyMs: Date.now() - startTime,
      clientIp,
      userAgent,
    });

    const newHeaders = new Headers(response.headers);
    newHeaders.set("X-Relay-Token", token.tokenPrefix + "...");

    return new Response(response.body, {
      status: response.status,
      headers: newHeaders,
    });
  } catch (error) {
    // buildErrorBody() routes through sanitizeErrorMessage(), which strips
    // stack traces and absolute file paths.
    const message = error instanceof Error ? error.message : "Unknown error";
    return jsonError(500, message);
  }
}

export const POST = withChatAdmission(postHandler);
