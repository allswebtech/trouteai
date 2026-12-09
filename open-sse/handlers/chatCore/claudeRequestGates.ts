/**
 * Two small Claude-specific decisions chatCore makes on every Claude-wire request, kept here so
 * each can be tested on its own.
 */

import { HTTP_STATUS } from "../../config/constants.ts";
import { FORMATS } from "../../translator/formats.ts";
import { isClaudeCodeCompatibleProvider } from "../../services/claudeCodeCompatible.ts";
import {
  isAnthropicRequestNotAllowed,
  isClaudeUpstreamProvider,
} from "../../services/errorClassifier.ts";

/**
 * Whether the client's tool names go to the upstream unprefixed. Only first-party Anthropic
 * ("claude") gets them bare: a real Claude Code client must keep its native tool names (Anthropic
 * rejects "proxy_Bash"). Every other provider that merely speaks Claude's wire format keeps the
 * prefix, so a third-party client's own tool (for example a "web_fetch" function) cannot collide
 * with Claude's reserved tool names.
 */
export function shouldDisableClaudeToolPrefix(
  targetFormat: string,
  provider: string | null | undefined
): boolean {
  return targetFormat === FORMATS.CLAUDE && provider === "claude";
}

/**
 * Whether a 403 from a Claude provider is the per-request "Request not allowed" refusal. That is
 * not a token problem, so a refresh and resend would only fail again. The body is read off a
 * clone, so the original response stays intact for the error path. Only a Claude 403 on an
 * account with a refresh token is read at all; every other response returns false at once.
 */
export async function isClaudeRequestNotAllowed403(
  response: Response,
  provider: string | null | undefined,
  credentials: { refreshToken?: unknown } | null | undefined
): Promise<boolean> {
  if (response.status !== HTTP_STATUS.FORBIDDEN) return false;
  if (!isClaudeUpstreamProvider(provider) && !isClaudeCodeCompatibleProvider(provider)) {
    return false;
  }
  const refreshToken = credentials?.refreshToken;
  if (typeof refreshToken !== "string" || refreshToken.length === 0) return false;
  const body = await response
    .clone()
    .text()
    .catch(() => "");
  return isAnthropicRequestNotAllowed(body);
}
