// Visible-thinking guard for the `redact-thinking-*` Anthropic beta.
//
// Our shape-derived and static API-key beta sets include `redact-thinking-2026-02-12`.
// With that beta active, Anthropic returns thinking blocks whose `thinking` string is
// empty (signature only), which silently overrides a client that explicitly asked for
// readable thinking via `thinking.display: "summarized"` (e.g. @ai-sdk/anthropic, OpenCode).
//
// Rule: drop the redact beta from the outgoing header when the request body asks for
// summarized thinking, or when the operator sets TROUTEAI_REDACT_THINKING=false — unless the
// client itself negotiated a redact-thinking beta in its own anthropic-beta.
//
// Claude OAuth exception: `redact-thinking-2026-02-12` is part of the Claude Code OAuth wire
// fingerprint, so on an OAuth request the header is left untouched unless the operator sets
// TROUTEAI_CLAUDE_OAUTH_SUMMARIZED_THINKING_UNREDACTED=true (off by default).

type EnvLike = Record<string, string | undefined>;

export const CLAUDE_OAUTH_SUMMARIZED_THINKING_ENV =
  "TROUTEAI_CLAUDE_OAUTH_SUMMARIZED_THINKING_UNREDACTED";

/** True only when the operator lets a Claude subscription request drop the redact beta. */
export function isClaudeOAuthSummarizedThinkingUnredacted(env: EnvLike = process.env): boolean {
  const raw = env[CLAUDE_OAUTH_SUMMARIZED_THINKING_ENV];
  if (typeof raw !== "string") return false;
  return ["true", "1", "yes", "on"].includes(raw.trim().toLowerCase());
}

export const REDACT_THINKING_BETA_PREFIX = "redact-thinking-";

function isRedactThinkingToken(token: string): boolean {
  return token.trim().toLowerCase().startsWith(REDACT_THINKING_BETA_PREFIX);
}

export function isRedactThinkingDisabledByEnv(env: EnvLike = process.env): boolean {
  const raw = env.TROUTEAI_REDACT_THINKING;
  if (typeof raw !== "string") return false;
  return ["false", "0", "off", "no"].includes(raw.trim().toLowerCase());
}

export function requestsSummarizedThinking(body: unknown): boolean {
  if (!body || typeof body !== "object") return false;
  const thinking = (body as Record<string, unknown>).thinking;
  if (!thinking || typeof thinking !== "object") return false;
  const display = (thinking as Record<string, unknown>).display;
  return typeof display === "string" && display.trim().toLowerCase() === "summarized";
}

export function clientNegotiatedRedactThinking(clientBeta: string | null | undefined): boolean {
  if (typeof clientBeta !== "string") return false;
  return clientBeta.split(",").some(isRedactThinkingToken);
}

/** True when we must not keep a redact-thinking beta we added on our own. */
export function shouldSuppressRedactThinking(
  body: unknown,
  clientBeta?: string | null,
  env: EnvLike = process.env
): boolean {
  if (clientNegotiatedRedactThinking(clientBeta)) return false;
  return requestsSummarizedThinking(body) || isRedactThinkingDisabledByEnv(env);
}

/**
 * Remove `redact-thinking-*` tokens (any casing) from the outbound anthropic-beta header when
 * the client asked for readable summarized thinking (or the operator disabled the beta) and the
 * client did not negotiate redact-thinking itself. An OAuth request is left untouched — the beta
 * is part of its wire fingerprint — unless the operator opted in (see above). Mutates `headers`;
 * returns true when the header changed.
 */
export function stripRedactThinkingBetaForVisibleThinking(
  headers: Record<string, string>,
  body: unknown,
  clientHeaders?: Record<string, string> | null,
  options: { claudeOAuth?: boolean; env?: EnvLike } = {}
): boolean {
  const env = options.env ?? process.env;
  if (options.claudeOAuth === true && !isClaudeOAuthSummarizedThinkingUnredacted(env)) return false;
  const clientBeta = clientHeaders
    ? (Object.entries(clientHeaders).find(([key]) => key.toLowerCase() === "anthropic-beta")?.[1] ??
      null)
    : null;
  if (!shouldSuppressRedactThinking(body, clientBeta, env)) return false;

  let changed = false;
  for (const key of Object.keys(headers)) {
    if (key.toLowerCase() !== "anthropic-beta" || typeof headers[key] !== "string") continue;
    const tokens = headers[key]
      .split(",")
      .map((value) => value.trim())
      .filter(Boolean);
    const kept = tokens.filter((value) => !isRedactThinkingToken(value));
    if (kept.length !== tokens.length) {
      // An empty `anthropic-beta: ""` is not the same as no header; remove it instead.
      if (kept.length === 0) delete headers[key];
      else headers[key] = kept.join(",");
      changed = true;
    }
  }
  return changed;
}
