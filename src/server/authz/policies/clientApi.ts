import { createHash } from "node:crypto";
import { isDashboardSessionAuthenticated } from "@/shared/utils/apiAuth.ts";
import { isSystemApiKeySecret } from "@/lib/db/apiKeys/systemKey";
import { recordApiKeyAuthTouch } from "@/lib/compliance/index";
import { classifyIpScope, getClientIpFromRequest } from "@/lib/ipUtils";
import { isFeatureFlagEnabled, isRequireApiKeyEnabled } from "@/shared/utils/featureFlags";
import { extractApiKeyCandidates } from "@/sse/services/clientApiKeyResolver.ts";
import { isEntraSsoEnabled } from "../entra/config";
import { evaluateSsoAuth, looksLikeEntraJwt } from "../entra/evaluate";
import type { AuthOutcome, PolicyContext, RoutePolicy } from "../context";
import { allow, reject } from "../context";
import { isViaProxyRequest, requestPeerAddress } from "../peerContext";

const HANDSHAKE_METHODS = new Set(["GET", "HEAD", "OPTIONS"]);

function isWsHandshake(ctx: PolicyContext): boolean {
  if (ctx.classification.normalizedPath !== "/api/v1/ws") return false;
  if (!HANDSHAKE_METHODS.has(ctx.request.method.toUpperCase())) return false;

  try {
    return new URL(ctx.request.url, "http://localhost").searchParams.get("handshake") === "1";
  } catch {
    return false;
  }
}

function maskKeyId(apiKey: string): string {
  const tail = apiKey.slice(-4);
  return `key_${tail}`;
}

function redactCredentials(
  value: string | null,
  credentials: Array<string | null | undefined>
): string | null {
  if (!value) return null;
  let sanitized = value;
  for (const credential of credentials) {
    if (credential) sanitized = sanitized.split(credential).join("[redacted]");
  }
  return sanitized;
}

function getAuthTouchClientIp(ctx: PolicyContext): string {
  const peerAddress = requestPeerAddress(ctx);
  const peerScope = classifyIpScope(peerAddress);
  const trustedProxyHop =
    isViaProxyRequest(ctx) && (peerScope === "loopback" || peerScope === "private");

  return getClientIpFromRequest({
    headers: ctx.request.headers,
    // A token-validated proxy stamp plus a local/private socket peer is the
    // app's trusted-proxy boundary. Withhold that hop so ipUtils resolves the
    // forwarded client. Public/direct peers remain authoritative even if they
    // spoof forwarding headers.
    ip: trustedProxyHop ? undefined : (peerAddress ?? undefined),
  });
}

/**
 * Opt-in (default off): record the caller's IP and user-agent on auth-touch rows.
 * Off, the row still records which key was used, when, and on which path.
 */
export const API_KEY_AUDIT_CLIENT_DETAILS_FLAG = "API_KEY_AUDIT_CLIENT_DETAILS_ENABLED";

/**
 * Best-effort audit of a successful GET/HEAD API-key authentication (metadata and
 * discovery reads that never reach the inference call log). Honours noLog keys and
 * the env key, and redacts every presented credential from the recorded path/UA.
 * Client IP and user-agent are recorded only with API_KEY_AUDIT_CLIENT_DETAILS_FLAG on.
 */
async function recordClientApiAuthTouch(
  ctx: PolicyContext,
  credential: string,
  credentials: string[]
): Promise<void> {
  const method = ctx.request.method.toUpperCase();
  if (method !== "GET" && method !== "HEAD") return;
  // Best effort end to end: the key already validated, so a failure in the metadata
  // lookup, IP resolution or redaction must never change the auth outcome.
  try {
    const { getApiKeyMetadata } = await import("../../../lib/db/apiKeys");
    const metadata = await getApiKeyMetadata(credential);
    if (!metadata || metadata.id === "env-key" || metadata.noLog === true) return;
    const withClientDetails = isFeatureFlagEnabled(API_KEY_AUDIT_CLIENT_DETAILS_FLAG);
    recordApiKeyAuthTouch({
      apiKeyId: metadata.id,
      method,
      normalizedPath: redactCredentials(ctx.classification.normalizedPath, credentials) || "/",
      ipAddress: withClientDetails ? getAuthTouchClientIp(ctx) : null,
      userAgent: withClientDetails
        ? redactCredentials(ctx.request.headers.get("user-agent"), [
            ...credentials,
            metadata.keyHash,
          ])
        : null,
      requestId: ctx.requestId,
    });
  } catch {
    // Observability only; never block or reject an authenticated request.
  }
}

/** The one route a relay token opens; the route checks the token's limits and models itself. */
const RELAY_CHAT_PATH = "/api/v1/relay/chat/completions";

/** The relay credential as the relay route reads it: a Bearer token, else X-Relay-Token. */
function readRelayCredential(request: Request): string | null {
  const bearer = (request.headers.get("authorization") || "").match(/^Bearer\s+(.+)$/i);
  const raw = bearer ? bearer[1] : request.headers.get("x-relay-token");
  const token = raw?.trim();
  return token ? token : null;
}

/**
 * A relay token is not an API key: with REQUIRE_API_KEY on, the relay chat route would be
 * refused before it can check its own credential. On that path only, an enabled token that
 * has not expired is let through; anything else falls back to the API-key rules.
 */
async function evaluateRelayToken(ctx: PolicyContext): Promise<AuthOutcome | null> {
  if (ctx.classification.normalizedPath !== RELAY_CHAT_PATH) return null;
  if (ctx.request.method.toUpperCase() !== "POST") return null;
  const raw = readRelayCredential(ctx.request as Request);
  if (!raw) return null;
  try {
    const { getRelayTokenByHash } = await import("../../../lib/db/relayProxies");
    const token = getRelayTokenByHash(createHash("sha256").update(raw).digest("hex"));
    if (!token) return null;
    if (token.expiresAt && Math.floor(Date.now() / 1000) > token.expiresAt) return null;
    return allow({ kind: "relay_token", id: `relay_${token.tokenPrefix}` });
  } catch {
    // A failed lookup admits nothing: the API-key rules decide.
    return null;
  }
}

async function evaluatePresentedKeys(
  ctx: PolicyContext,
  credentials: string[]
): Promise<AuthOutcome | null> {
  const { getPresentedApiKeyStatus } = await import("../../../lib/db/apiKeys");
  for (const credential of credentials) {
    // Bind identity and usage to the credential that actually validated.
    const status = await getPresentedApiKeyStatus(credential);
    if (status === "system") return reject(401, "AUTH_002", "Invalid API key");
    if (status === "valid") {
      await recordClientApiAuthTouch(ctx, credential, credentials);
      return allow({ kind: "client_api_key", id: maskKeyId(credential) });
    }
  }
  return null;
}

export const clientApiPolicy: RoutePolicy = {
  routeClass: "CLIENT_API",
  async evaluate(ctx: PolicyContext): Promise<AuthOutcome> {
    // Every credential the client presented, in precedence order (Bearer,
    // x-api-key, x-goog-api-key, path-scoped `/vscode/<key>/…` token).
    // A non-"Bearer <token>" Authorization header (an empty "Bearer ", or a
    // client's own non-TRouteAI token — VS Code Copilot sends one even when the
    // TRouteAI key lives in the URL path of a /vscode tokenized endpoint) must
    // NOT short-circuit auth, and neither may an unrelated Bearer sent ALONGSIDE
    // a valid x-api-key (Claude Code with a claude.ai session or
    // ANTHROPIC_AUTH_TOKEN): the request is accepted when ANY credential validates.
    const credentials = extractApiKeyCandidates(ctx.request as Request);
    if (credentials.some(isSystemApiKeySecret)) return reject(401, "AUTH_002", "Invalid API key");
    const relayOutcome = await evaluateRelayToken(ctx);
    if (relayOutcome) return relayOutcome;
    if (credentials.length === 0) {
      // The WS descriptor handshake is a metadata read; the route handler
      // performs the actual wsAuth/dashboard/API-key decision and returns the
      // protocol details the browser needs before opening the socket.
      if (isWsHandshake(ctx)) {
        return allow({ kind: "anonymous", id: "ws-handshake" });
      }

      if (await isDashboardSessionAuthenticated(ctx.request)) {
        return allow({ kind: "dashboard_session", id: "dashboard" });
      }

      if (!isRequireApiKeyEnabled()) {
        return allow({ kind: "anonymous", id: "local" });
      }

      return reject(
        401,
        "AUTH_002",
        'API key missing. Send it as "Authorization: Bearer YOUR_API_KEY". Create a key in Dashboard > API Keys.'
      );
    }

    // Runs before validateApiKey, but only while SSO is actually configured —
    // otherwise a client's own unrelated JWT would stop degrading to anonymous
    // under REQUIRE_API_KEY=false. Once SSO does claim a bearer, its outcome is
    // FINAL: falling through would let that same branch turn an Entra outage
    // into open access. The highest-precedence credential is the one SSO
    // inspects (Claude Code's apiKeyHelper sends the JWT as both Bearer and
    // x-api-key, so it is always first).
    const primary = credentials[0];
    if (looksLikeEntraJwt(primary) && (await isEntraSsoEnabled())) {
      const verdict = await evaluateSsoAuth(primary);
      if (!verdict.ok) {
        const failure = verdict as { status: number; code: string; message: string };
        return reject(failure.status, failure.code, failure.message);
      }
      return allow({
        kind: "sso_user",
        id: verdict.oid,
        label: verdict.upn || undefined,
      });
    }

    const keyOutcome = await evaluatePresentedKeys(ctx, credentials);
    if (keyOutcome) return keyOutcome;

    // When REQUIRE_API_KEY is off, a stale CLI config (Codex
    // Desktop auto-config, Hermes, etc.) carrying an invalid Bearer
    // shouldn't 401 the whole request — REQUIRE_API_KEY=false means
    // "anonymous traffic is allowed", so an invalid key should degrade to
    // anonymous instead of rejecting. We log a warning so the bad key is
    // still observable in the request log.
    if (!isRequireApiKeyEnabled()) {
      console.warn(
        `[clientApiPolicy] invalid bearer presented to ${ctx.classification.normalizedPath} ` +
          `but REQUIRE_API_KEY=false — falling through to anonymous (key_id=${maskKeyId(credentials[0])})`
      );
      return allow({ kind: "anonymous", id: "local" });
    }
    return reject(
      401,
      "AUTH_002",
      "Invalid API key. Check the key or create a new one in Dashboard > API Keys."
    );
  },
};
