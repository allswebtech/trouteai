/**
 * webFetchInterception.ts — provider-native `web_fetch` tool interception.
 * Structural twin of webSearchFallback.ts: pure request-body /
 * tool-array transformation only, no HTTP fetch, no streaming/SSE, no abort-signal
 * handling here. Rewrites a provider-native `web_fetch` tool declaration into a
 * synthetic `trouteai_web_fetch` function tool; the actual `/v1/web/fetch` call
 * happens later, once the model emits that synthetic tool call, through the existing
 * generic tool-call execution path (@/lib/skills/interception::handleToolCallExecution).
 */

import { FORMATS } from "../translator/formats.ts";

export const TROUTEAI_WEB_FETCH_FALLBACK_TOOL_NAME = "trouteai_web_fetch";
// "web_fetch" mirrors the Responses-API-style built-in tool type convention already
// used for web_search; "web_fetch_20250910" is Anthropic's dated server-tool type.
const WEB_FETCH_TOOL_TYPES = new Set(["web_fetch", "web_fetch_20250910"]);

type JsonRecord = Record<string, unknown>;
type WebFetchFallbackBody = JsonRecord & {
  tools?: unknown;
  tool_choice?: unknown;
};

export interface WebFetchFallbackPlan {
  enabled: boolean;
  toolName: string | null;
  convertedToolCount: number;
}

function toRecord(value: unknown): JsonRecord {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as JsonRecord) : {};
}

function isBuiltInWebFetchTool(tool: unknown): tool is JsonRecord {
  const toolRecord = toRecord(tool);
  const toolType = typeof toolRecord.type === "string" ? toolRecord.type : "";
  return WEB_FETCH_TOOL_TYPES.has(toolType) && !toolRecord.function;
}

function isBuiltInWebFetchToolChoice(toolChoice: unknown, toolNames: Set<string>): boolean {
  const choice = toRecord(toolChoice);
  const toolType = typeof choice.type === "string" ? choice.type : "";
  if (WEB_FETCH_TOOL_TYPES.has(toolType)) return true;
  // Anthropic names a server tool by name ({ type: "tool", name: "web_fetch" }). A client tool of
  // its own named web_fetch keeps its forced choice.
  return (
    !toolNames.has("web_fetch") &&
    (toolType === "tool" || toolType === "function") &&
    (choice.name === "web_fetch" || toRecord(choice.function).name === "web_fetch")
  );
}

function buildFallbackParameters(): JsonRecord {
  return {
    type: "object",
    additionalProperties: false,
    properties: {
      url: {
        type: "string",
        description: "The URL to fetch and extract content from.",
      },
      format: {
        type: "string",
        enum: ["markdown", "html", "links", "screenshot"],
        description: "Desired output format. Defaults to markdown.",
      },
      include_metadata: {
        type: "boolean",
        description: "Whether to include page metadata (title, description) in the result.",
      },
    },
    required: ["url"],
  };
}

/**
 * The fallback tool in the shape of the body it is put into: the client's, before translation
 * (as for web search), so the translator converts it like any other tool.
 */
function buildFallbackTool(bodyFormat?: string | null): JsonRecord {
  const name = TROUTEAI_WEB_FETCH_FALLBACK_TOOL_NAME;
  const description = [
    "Fetch and extract the content of a specific URL.",
    "Use this when the user references a URL or asks you to read or summarize a specific page.",
  ].join(" ");
  const parameters = buildFallbackParameters();

  // Responses API expects FLAT function tools ({ type, name, parameters }), whereas
  // Chat Completions expects NESTED ({ type, function: { name, parameters } }) — see
  // the identical note in webSearchFallback.ts.
  if (bodyFormat === FORMATS.OPENAI_RESPONSES) {
    return { type: "function", name, description, parameters };
  }

  // Anthropic Messages takes flat Anthropic tools ({ name, input_schema }); a nested function
  // tool in a Claude body is refused by Anthropic and dropped by the Claude translator.
  if (bodyFormat === FORMATS.CLAUDE) {
    return { name, description, input_schema: parameters };
  }

  return {
    type: "function",
    function: { name, description, parameters },
  };
}

export function supportsNativeWebFetchFallbackBypass({
  interceptFetchOverride,
}: {
  provider?: string | null;
  sourceFormat?: string | null;
  targetFormat?: string | null;
  nativeCodexPassthrough: boolean;
  // Per-model rule — resolveInterceptFetch() in src/lib/db/interceptionRules.ts.
  // true = force interception; anything else (false/undefined, i.e. no operator
  // opt-in) = native passthrough. Unlike its interceptSearch sibling — which
  // predates the opt-in rule and mirrors the older native-bypass heuristics
  // by default — web_fetch interception is BRAND NEW behavior, so it
  // stays strictly opt-in with no heuristic default: a request with no
  // interceptFetch DB row configured is byte-identical to the behavior before this feature
  // (the tool array is never touched), following the "opt-in, never
  // default-on" precedent and the zero-overhead-when-disabled requirement.
  interceptFetchOverride?: boolean;
}): boolean {
  return interceptFetchOverride !== true;
}

export function prepareWebFetchFallbackBody<T extends WebFetchFallbackBody>(
  body: T,
  options: {
    provider?: string | null;
    sourceFormat?: string | null;
    targetFormat?: string | null;
    nativeCodexPassthrough: boolean;
    interceptFetchOverride?: boolean;
  }
): { body: T; fallback: WebFetchFallbackPlan } {
  const tools = Array.isArray(body.tools) ? body.tools : null;
  if (!tools || tools.length === 0) {
    return {
      body,
      fallback: { enabled: false, toolName: null, convertedToolCount: 0 },
    };
  }

  const builtInFetchTools = tools.filter(isBuiltInWebFetchTool);
  if (builtInFetchTools.length === 0) {
    return {
      body,
      fallback: { enabled: false, toolName: null, convertedToolCount: 0 },
    };
  }

  if (supportsNativeWebFetchFallbackBypass(options)) {
    return {
      body,
      fallback: { enabled: false, toolName: null, convertedToolCount: 0 },
    };
  }

  const toolNames = new Set<string>();
  const preservedTools = tools.filter((tool) => {
    if (isBuiltInWebFetchTool(tool)) return false;
    const toolRecord = toRecord(tool);
    const functionRecord = toRecord(toolRecord.function);
    const name =
      typeof functionRecord.name === "string"
        ? functionRecord.name
        : typeof toolRecord.name === "string"
          ? toolRecord.name
          : "";
    if (name.trim().length > 0) {
      toolNames.add(name.trim());
    }
    return true;
  });

  // Called before translation, so the injected tool and choice speak the client's format; a
  // caller without a source format keeps the target's.
  const bodyFormat = options.sourceFormat ?? options.targetFormat;

  if (!toolNames.has(TROUTEAI_WEB_FETCH_FALLBACK_TOOL_NAME)) {
    preservedTools.unshift(buildFallbackTool(bodyFormat));
  }

  const nextBody: T = {
    ...body,
    tools: preservedTools as T["tools"],
  };

  if (isBuiltInWebFetchToolChoice(body.tool_choice, toolNames)) {
    nextBody.tool_choice = (
      bodyFormat === FORMATS.CLAUDE
        ? { type: "tool", name: TROUTEAI_WEB_FETCH_FALLBACK_TOOL_NAME }
        : bodyFormat === FORMATS.OPENAI_RESPONSES
          ? { type: "function", name: TROUTEAI_WEB_FETCH_FALLBACK_TOOL_NAME }
          : { type: "function", function: { name: TROUTEAI_WEB_FETCH_FALLBACK_TOOL_NAME } }
    ) as T["tool_choice"];
  }

  return {
    body: nextBody,
    fallback: {
      enabled: true,
      toolName: TROUTEAI_WEB_FETCH_FALLBACK_TOOL_NAME,
      convertedToolCount: builtInFetchTools.length,
    },
  };
}
