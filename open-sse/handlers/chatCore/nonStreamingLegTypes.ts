import type { HttpAttemptSelection } from "../../utils/providerHttpAttempts.ts";

/** Types of one non-streaming provider leg and its client translation (type-only module). */

export interface ProviderLegUsage {
  prompt_tokens: number;
  completion_tokens: number;
  total_tokens: number;
  cached_tokens?: number;
  cache_read_input_tokens?: number;
  cache_creation_input_tokens?: number;
  reasoning_tokens?: number;
  cost_in_usd_ticks?: number;
}

export interface ProviderLegReceipt {
  index: number;
  connectionId: string;
  provider: string;
  model: string;
  startedAt: string;
  endedAt: string;
  latencyMs: number;
  httpStatus: number;
  errorType: string | null;
  usage: ProviderLegUsage | null;
  serviceTier: string | null;
  computedCostUsd: number | null;
  toolCalls: Array<{ id: string; name: string }>;
  termination: string;
  clientVisible: boolean;
}

export interface ChatCoreErrorResult {
  success: false;
  status: number;
  response: Response;
  error?: string;
  errorCode?: string;
  errorType?: string;
  retryAfterMs?: number;
  /** Wait for internal use (cooldown, lockout); capped by the provider ceiling when set. */
  internalRetryAfterMs?: number | null;
  originalError?: unknown;
  rawMessage?: string;
  upstreamHeaders?: Headers;
  upstreamErrorBody?: unknown;
}

export type NonStreamingProviderLegResult =
  | {
      kind: "ok";
      upstreamHttpSelection?: HttpAttemptSelection | null;
      response: Record<string, unknown>;
      providerBody: Record<string, unknown>;
      providerRequest: Record<string, unknown>;
      usage: ProviderLegUsage | null;
      /**
       * Full provider usage extracted before the client translate changed the body
       * (cost/credit fields, estimate marker included). Billing source of truth.
       */
      billingUsage?: Record<string, unknown> | null;
      responsePayloadFormat: string;
      looksLikeSSE: boolean;
      connectionId: string;
      headers: Headers;
      requestHeaders?: Record<string, string>;
      requestUrl?: string;
      upstreamResponse?: Response;
      receipt: ProviderLegReceipt;
    }
  | {
      kind: "error";
      upstreamHttpSelection?: HttpAttemptSelection | null;
      result: ChatCoreErrorResult;
      upstreamDiagnostic?: Record<string, unknown>;
      receipt: ProviderLegReceipt;
      usage: ProviderLegUsage | null;
    };

export interface NonStreamingClientTranslateInput {
  responseBody: Record<string, unknown>;
  responsePayloadFormat: string;
  clientResponseFormat: string;
  sourceFormat: string;
  provider: string;
  model: string;
  requestBody: Record<string, unknown>;
  /**
   * The client's own request body (before translation to the provider format), for client
   * intent the translation drops (e.g. `response_format` becomes a system instruction for
   * Claude targets). Falls back to `requestBody`.
   */
  clientRequestBody?: Record<string, unknown> | null;
  /**
   * Transcript used for the no-tool-call reasoning replay: the client-translated Chat
   * `messages`, or for a Responses-shaped body the pivot transcript translateRequest reports.
   */
  historyMessages?: unknown[] | null;
  /** Connection+family scoped Gemini thought-signature namespace. */
  signatureNamespace?: string | null;
  responseToolNameMap: Map<string, string> | null;
  customToolNames?: ReadonlySet<string>;
  requestToolIdentityMap: Map<string, { namespace?: string; name: string }> | null;
  reasoningCacheScope: string | null;
  /** The upstream's wire format (Claude to a Claude client keeps every usage field). */
  targetFormat?: string;
  clientHeaders: Headers | Record<string, unknown> | null;
  isClaudeCodeCompatible: boolean;
  /** Serving connection id; the Claude thinking store binds entries on it. */
  connectionId?: string | null;
  /**
   * The client's explicit thinking intent for this request (the value the streaming path
   * gives the SSE translator). `undefined` keeps the legacy relay.
   */
  requestedThinking?: boolean;
  phase: "intermediate" | "final";
}

export interface NonStreamingClientTranslateResult {
  response: Record<string, unknown>;
}
