// URL/format normalizers for provider key validation. Pure string helpers extracted from
// validation.ts (god-file decomposition): no I/O, no side effects — they only shape base URLs
// and chat endpoints per provider format. Behavior is byte-identical to the original inline defs.
import {
  stripAnthropicMessagesSuffix,
  stripClaudeCodeCompatibleEndpointSuffix,
} from "@trouteai/open-sse/services/claudeCodeCompatible.ts";
import { isOpenAICompatibleProvider } from "@/shared/constants/providers";

export const OPENAI_LIKE_FORMATS = new Set(["openai", "openai-responses"]);
export const GEMINI_LIKE_FORMATS = new Set(["gemini"]);

export function normalizeBaseUrl(baseUrl: string) {
  // Guard against a non-string baseUrl reaching .trim() / .replace()
  // where NVIDIA NIM validation surfaced as `e.startsWith is not a function`
  // after the bundler renamed `baseUrl` to `e`. Any malformed providerSpecificData
  // (e.g. saved as object from a UI bug) would otherwise crash mid-validation.
  const value = typeof baseUrl === "string" ? baseUrl : "";
  return value.trim().replace(/\/$/, "");
}

const MESSAGES_SUFFIX = "/messages";

// ASCII-only case-insensitive match, like a regular expression's `i` flag without `u`.
function matchesAsciiAt(value: string, at: number, literal: string): boolean {
  if (at < 0 || at + literal.length > value.length) return false;
  for (let k = 0; k < literal.length; k++) {
    const c = value.charCodeAt(at + k);
    if ((c >= 65 && c <= 90 ? c + 32 : c) !== literal.charCodeAt(k)) return false;
  }
  return true;
}

/**
 * Removes a trailing "/messages" endpoint, with an optional "?query" (no "#") after it, and
 * with `allowVersion` also "/v<digits>/messages". Gives the same result as
 * `/\/messages(?:\?[^#]*)?$/i` (or `/\/(?:v\d+\/)?messages(?:\?[^#]*)?$/i`) but in linear
 * time: those expressions take quadratic time on a long base URL repeating "/messages?".
 */
export function stripMessagesEndpointSuffix(value: string, allowVersion = false): string {
  const lastHash = value.lastIndexOf("#");
  let start = -1;
  for (let j = 0; j + MESSAGES_SUFFIX.length <= value.length; j++) {
    if (!matchesAsciiAt(value, j, MESSAGES_SUFFIX)) continue;
    const end = j + MESSAGES_SUFFIX.length;
    if (end !== value.length && !(value[end] === "?" && lastHash < end)) continue;
    let matchStart = j;
    if (allowVersion) {
      let d = j - 1;
      while (d >= 0 && value.charCodeAt(d) >= 48 && value.charCodeAt(d) <= 57) d--;
      if (d < j - 1 && d >= 1 && (value[d] === "v" || value[d] === "V") && value[d - 1] === "/") {
        matchStart = d - 1;
      }
    }
    // The first match is the leftmost: a later "/v<digits>" prefix cannot reach back past it.
    start = matchStart;
    break;
  }
  return start === -1 ? value : value.slice(0, start);
}

/** Removes every trailing "/". Same result as `.replace(/\/+$/, "")`, in linear time. */
export function trimTrailingSlashes(value: string): string {
  let end = value.length;
  while (end > 0 && value.charCodeAt(end - 1) === 47) end--;
  return end === value.length ? value : value.slice(0, end);
}

/**
 * Shape an OpenAI-compatible base URL into its `/v1/chat/completions` route. Accepts the API
 * root, a `/v1` root, a `/v1/models` URL, or a full `/v1/chat/completions` URL. Used by the
 * validators whose public `/v1/models` cannot prove a key (Zylo, Inception).
 */
export function resolveV1ChatCompletionsUrl(baseUrl: string) {
  const normalized = normalizeBaseUrl(baseUrl);
  if (!normalized) return "";
  const cleaned = normalized
    .replace(/\/chat\/completions$/, "")
    .replace(/\/models$/, "")
    .replace(/\/v1$/, "");
  return `${cleaned}/v1/chat/completions`;
}

const AZURE_DEPLOYMENTS_PATH = "/openai/deployments/";
const AZURE_CHAT_PATH = "/chat/completions";

function isLineTerminator(c: number): boolean {
  return c === 10 || c === 13 || c === 0x2028 || c === 0x2029;
}

// Same result as `.replace(/\/openai\/deployments\/[^/]+\/chat\/completions.*$/i, "")`, in
// linear time: that expression takes quadratic time on a long input repeating the path.
function stripAzureDeploymentChatPath(value: string): string {
  let lastBreak = -1;
  for (let k = value.length - 1; k >= 0; k--) {
    if (isLineTerminator(value.charCodeAt(k))) {
      lastBreak = k;
      break;
    }
  }
  for (let i = 0; i + AZURE_DEPLOYMENTS_PATH.length <= value.length; i++) {
    if (!matchesAsciiAt(value, i, AZURE_DEPLOYMENTS_PATH)) continue;
    const segmentStart = i + AZURE_DEPLOYMENTS_PATH.length;
    const slash = value.indexOf("/", segmentStart);
    if (slash <= segmentStart) continue; // the deployment name needs one character or more
    if (!matchesAsciiAt(value, slash, AZURE_CHAT_PATH)) continue;
    if (lastBreak >= slash + AZURE_CHAT_PATH.length) continue; // "." stops at a line break
    return value.slice(0, i);
  }
  return value;
}

export function normalizeAzureOpenAIBaseUrl(baseUrl: string) {
  return stripAzureDeploymentChatPath(normalizeBaseUrl(baseUrl).replace(/\/openai$/i, ""));
}

export function normalizeAnthropicBaseUrl(baseUrl: string) {
  return stripAnthropicMessagesSuffix(baseUrl || "");
}

export function normalizeClaudeCodeCompatibleBaseUrl(baseUrl: string) {
  return stripClaudeCodeCompatibleEndpointSuffix(baseUrl || "");
}

export function addModelsSuffix(baseUrl: string) {
  const normalized = normalizeBaseUrl(baseUrl);
  if (!normalized) return "";

  // Endpoint URLs can carry request-only query flags (for example Kimi Code's
  // `/messages?beta=true`). A models probe targets a sibling path, so preserve
  // only the URL before the query/hash before replacing the endpoint suffix.
  const separatorIndex = normalized.search(/[?#]/);
  const endpoint = separatorIndex === -1 ? normalized : normalized.slice(0, separatorIndex);

  const suffixes = ["/chat/completions", "/responses", "/chat", "/messages"];
  if (endpoint.endsWith("/models")) {
    return endpoint;
  }
  for (const suffix of suffixes) {
    if (endpoint.endsWith(suffix)) {
      return `${endpoint.slice(0, -suffix.length)}/models`;
    }
  }

  return `${endpoint}/models`;
}

export function resolveBaseUrl(entry: any, providerSpecificData: any = {}) {
  if (providerSpecificData?.baseUrl) return normalizeBaseUrl(providerSpecificData.baseUrl);
  if (entry?.baseUrl) return normalizeBaseUrl(entry.baseUrl);
  return "";
}

export function resolveChatUrl(provider: string, baseUrl: string, providerSpecificData: any = {}) {
  const normalized = normalizeBaseUrl(baseUrl);
  if (!normalized) return "";

  if (isOpenAICompatibleProvider(provider)) {
    if (providerSpecificData?.chatPath) {
      return `${normalized}${providerSpecificData.chatPath}`;
    }
    if (providerSpecificData?.apiType === "responses") {
      return `${normalized}/responses`;
    }
    return `${normalized}/chat/completions`;
  }

  if (
    normalized.endsWith("/chat/completions") ||
    normalized.endsWith("/responses") ||
    normalized.endsWith("/chat")
  ) {
    return normalized;
  }

  if (normalized.endsWith("/v1")) {
    return `${normalized}/chat/completions`;
  }

  return normalized;
}

export function normalizeHerokuChatUrl(baseUrl: string) {
  const normalized = normalizeBaseUrl(baseUrl);
  if (!normalized) return "";
  return normalized.endsWith("/v1/chat/completions")
    ? normalized
    : `${normalized}/v1/chat/completions`;
}

export function normalizeDatabricksChatUrl(baseUrl: string) {
  const normalized = normalizeBaseUrl(baseUrl);
  if (!normalized) return "";
  return normalized.endsWith("/chat/completions") ? normalized : `${normalized}/chat/completions`;
}

export function normalizeSnowflakeChatUrl(baseUrl: string) {
  const normalized = normalizeBaseUrl(baseUrl)
    .replace(/\/cortex\/inference:complete$/, "")
    .replace(/\/api\/v2$/, "");
  if (!normalized) return "";
  return `${normalized}/api/v2/cortex/inference:complete`;
}

export function normalizeGigachatChatUrl(baseUrl: string) {
  const normalized = normalizeBaseUrl(baseUrl).replace(/\/chat\/completions$/, "");
  if (!normalized) return "";
  return `${normalized}/chat/completions`;
}
