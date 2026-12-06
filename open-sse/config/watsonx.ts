import { stripTrailingSlashes, normalizeBaseUrl } from "../utils/urlSanitize.ts";

export const WATSONX_DEFAULT_BASE_URL = "https://ca-tor.ml.cloud.ibm.com/ml/gateway/v1";

export function normalizeWatsonxBaseUrl(value: string | null | undefined): string {
  const normalized = normalizeBaseUrl(value || WATSONX_DEFAULT_BASE_URL);
  if (!normalized) return WATSONX_DEFAULT_BASE_URL;

  // Drop a query or fragment first, so a pasted endpoint address loses its endpoint part too.
  // A plain search for the first "?" or "#" takes linear time on any input; /[?#].*$/ backtracked.
  const cut = normalized.search(/[?#]/);
  const noQuery = cut < 0 ? normalized : normalized.slice(0, cut);
  const stripped = stripTrailingSlashes(noQuery).replace(
    /\/(?:chat\/completions|completions|embeddings|models)$/i,
    ""
  );

  if (stripped.endsWith("/ml/gateway/v1")) {
    return stripped;
  }

  if (stripped.endsWith("/ml/gateway")) {
    return `${stripped}/v1`;
  }

  try {
    const parsed = new URL(stripped);
    if (!parsed.pathname || parsed.pathname === "/") {
      parsed.pathname = "/ml/gateway/v1";
    } else if (parsed.pathname.endsWith("/ml/gateway")) {
      parsed.pathname = `${parsed.pathname}/v1`;
    }
    parsed.search = "";
    parsed.hash = "";
    return stripTrailingSlashes(parsed.toString());
  } catch {
    return stripped;
  }
}

export function buildWatsonxChatUrl(value: string | null | undefined): string {
  return `${normalizeWatsonxBaseUrl(value)}/chat/completions`;
}

export function buildWatsonxModelsUrl(value: string | null | undefined): string {
  return `${normalizeWatsonxBaseUrl(value)}/models`;
}
