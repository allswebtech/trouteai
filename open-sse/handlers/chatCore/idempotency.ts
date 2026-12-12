import { createHash } from "node:crypto";
import { getIdempotencyKey, checkIdempotency } from "@/lib/idempotencyLayer";
import { calculateCost } from "@/lib/usage/costCalculator";
import { attachTRouteAIMetaHeaders } from "@/domain/trouteaiResponseMeta";
import { isRefusalOrUnavailableCompletion } from "@/lib/semanticCache";
import { echoModelInObject } from "../../services/responseModelEcho.ts";
import type { ModelServiceTierSelection } from "../../utils/modelServiceTier.ts";
import type { EffectiveServiceTier } from "./serviceTier.ts";

type HeadersLike = Headers | Record<string, unknown> | null | undefined;
type IdempotencyRequest = { headers?: HeadersLike } | null | undefined;
type LoggerLike = { debug?: (...args: unknown[]) => void } | null | undefined;
type IdempotencyReplay = { success: true; response: Response };
type IdempotencyReplayContext = {
  provider: string;
  model: string;
  effectiveServiceTier: EffectiveServiceTier | null | undefined;
  startTime: number;
  log: LoggerLike;
  /** The name to answer with (the client's own string), or null to keep the stored one. */
  echoModel?: string | null;
  /** The model string the client sent, for the routing headers. */
  requestedModel?: string | null;
};

const IDEMPOTENCY_SEMANTIC_FIELDS = [
  "messages",
  "input",
  "instructions",
  "tools",
  "tool_choice",
  "response_format",
  "text",
  "temperature",
  "top_p",
  "max_tokens",
  "max_completion_tokens",
  "max_output_tokens",
  "reasoning",
  "parallel_tool_calls",
  "stream",
  "stop",
  "seed",
  "n",
  "modalities",
  "audio",
  "frequency_penalty",
  "presence_penalty",
  "logit_bias",
  "logprobs",
  "top_logprobs",
  "verbosity",
  "previous_response_id",
  "conversation",
  "prompt",
  "include",
  "truncation",
  "service_tier",
  "prediction",
  "web_search_options",
  // Gemini's request shape.
  "contents",
  "systemInstruction",
  "generationConfig",
] as const;

// The prompt fields of the three client shapes. A body that has `messages` is a chat request:
// its `input` or `contents` is not read by the chat translator, so it does not change the key.
const ALTERNATE_PROMPT_FIELDS: ReadonlySet<string> = new Set(["input", "contents"]);

function stableSerialize(value: unknown): string {
  if (value === undefined) return "undefined";
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(stableSerialize).join(",")}]`;

  const record = value as Record<string, unknown>;
  return `{${Object.keys(record)
    .sort()
    .filter((key) => record[key] !== undefined)
    .map((key) => `${JSON.stringify(key)}:${stableSerialize(record[key])}`)
    .join(",")}}`;
}

function semanticRequestBody(body: unknown, legacyMessages: unknown): Record<string, unknown> {
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    return { messages: legacyMessages };
  }
  const request = body as Record<string, unknown>;
  const isChat = request.messages !== undefined;
  return Object.fromEntries(
    IDEMPOTENCY_SEMANTIC_FIELDS.filter(
      (field) => request[field] !== undefined && !(isChat && ALTERNATE_PROMPT_FIELDS.has(field))
    ).map((field) => [field, request[field]])
  );
}

/**
 * NEXA fusion-idempotency fix: compose the effective idempotency key from the raw
 * header key + target provider/model + a digest of semantic request fields.
 *
 * Why: combo-internal sub-requests (fusion panel members AND the judge) re-enter
 * chatCore SHARING the client's headers, so the raw `Idempotency-Key`/`x-request-id`
 * key was identical for all of them. A panel answer saved under the key and the
 * judge's check (~1ms later, well inside the 5s window) replayed it — the client
 * received a panel member's answer instead of the judge synthesis. Namespacing by
 * model separates panel members; the request digest separates the judge even when
 * it reuses a panel member's model (the judge body appends the judge directive
 * turn). A genuine client retry (same key, same model, same body) still replays.
 */
export function composeIdempotencyKey({
  rawKey,
  provider,
  model,
  messages,
  body,
  apiKeyId,
  modelServiceTier,
}: {
  rawKey: string | null | undefined;
  provider: string;
  model: string;
  messages: unknown;
  body?: unknown;
  /** A model suffix is resolved before translation and lives outside the client body. */
  modelServiceTier?: ModelServiceTierSelection;
  /** The calling API key: keeps one caller's replay from being served to another caller. */
  apiKeyId?: string | null;
}): string | null {
  if (!rawKey) return null;
  let digest = "";
  try {
    digest = createHash("sha256")
      .update(stableSerialize({ ...semanticRequestBody(body, messages), modelServiceTier }))
      .digest("hex")
      .slice(0, 16);
  } catch {
    digest = "nodigest";
  }
  return `${rawKey}|${apiKeyId ?? ""}|${provider}|${model}|${digest}`;
}

type AnswerRecord = Record<string, unknown>;
const asAnswerRecord = (value: unknown): AnswerRecord =>
  value && typeof value === "object" && !Array.isArray(value) ? (value as AnswerRecord) : {};

/**
 * False for an answer that must never be replayed: a refusal (Claude `stop_reason: "refusal"`, a
 * Chat choice with `finish_reason: "content_filter"`, a Responses body that is `incomplete` for
 * `content_filter`) or a notice that the model is not available. Such an answer is about one
 * upstream attempt: the next account, or the same request asked again, can be answered. A stored
 * one would answer every later attempt of a combo under the same key without asking anybody.
 */
export function isReplayableAnswer(body: unknown): boolean {
  const r = asAnswerRecord(body);
  if (r.stop_reason === "refusal") return false;
  const choices = Array.isArray(r.choices) ? r.choices : [];
  if (choices.some((choice) => asAnswerRecord(choice).finish_reason === "content_filter")) {
    return false;
  }
  if (
    r.status === "incomplete" &&
    asAnswerRecord(r.incomplete_details).reason === "content_filter"
  ) {
    return false;
  }
  return !isRefusalOrUnavailableCompletion(body);
}

/**
 * Resolve the request's idempotency key once and check the idempotency store. Returns the
 * resolved `idempotencyKey` alongside the cache `hit` so the caller can reuse the SAME key
 * for the later save path instead of re-deriving it.
 */
export async function checkIdempotencyCache({
  clientRawRequest,
  provider,
  model,
  body,
  apiKeyId,
  modelServiceTier,
  effectiveServiceTier,
  startTime,
  log,
  echoModel = null,
  requestedModel = null,
}: IdempotencyReplayContext & {
  clientRawRequest: IdempotencyRequest;
  body?: unknown;
  modelServiceTier?: ModelServiceTierSelection;
  /** The calling API key, so replays are never shared across callers. */
  apiKeyId?: string | null;
}): Promise<{ hit: IdempotencyReplay | null; idempotencyKey: string | null }> {
  // NEXA fusion-idempotency fix: namespace the raw header key (see composeIdempotencyKey).
  const rawIdempotencyKey = getIdempotencyKey(clientRawRequest?.headers);
  const idempotencyKey = composeIdempotencyKey({
    rawKey: rawIdempotencyKey,
    provider,
    model,
    messages: (body as { messages?: unknown } | undefined)?.messages,
    body,
    apiKeyId,
    modelServiceTier,
  });
  const hit = idempotencyKey
    ? await readIdempotencyResponse(idempotencyKey, {
        provider,
        model,
        effectiveServiceTier,
        startTime,
        log,
        echoModel,
        requestedModel,
      })
    : null;
  return { hit, idempotencyKey };
}

export async function readIdempotencyResponse(
  idempotencyKey: string,
  {
    provider,
    model,
    effectiveServiceTier,
    startTime,
    log,
    echoModel = null,
    requestedModel = null,
  }: IdempotencyReplayContext
): Promise<IdempotencyReplay | null> {
  const cachedIdemp = checkIdempotency(idempotencyKey);
  if (!cachedIdemp) return null;

  log?.debug?.("IDEMPOTENCY", `Hit for key=${idempotencyKey.slice(0, 12)}...`);
  const idempotentUsage =
    cachedIdemp.response && typeof cachedIdemp.response === "object"
      ? ((cachedIdemp.response as Record<string, unknown>).usage as
          Record<string, unknown> | undefined)
      : undefined;
  const idempotentCost = idempotentUsage
    ? await calculateCost(provider, model, idempotentUsage as Record<string, number>, {
        serviceTier: effectiveServiceTier,
      })
    : 0;
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
    "X-TRouteAI-Idempotent": "true",
  };
  attachTRouteAIMetaHeaders(headers, {
    provider,
    model,
    requestedModel,
    cacheHit: false,
    latencyMs: Date.now() - startTime,
    usage: idempotentUsage,
    costUsd: idempotentCost,
  });
  return {
    success: true,
    // A replay answers under the name this client sent, like the first answer did.
    response: new Response(
      JSON.stringify(
        echoModel && cachedIdemp.response && typeof cachedIdemp.response === "object"
          ? echoModelInObject(structuredClone(cachedIdemp.response), echoModel)
          : cachedIdemp.response
      ),
      { status: cachedIdemp.status, headers }
    ),
  };
}
