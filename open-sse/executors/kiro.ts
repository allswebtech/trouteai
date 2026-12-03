import {
  BaseExecutor,
  mergeUpstreamExtraHeaders,
  type ExecuteInput,
  type ExecutorLog,
  type ProviderCredentials,
} from "./base.ts";
import { PROVIDERS } from "../config/constants.ts";
import {
  getKiroMachineId,
  getKiroUserAgentHeaders,
  resolveKiroProfileArn,
} from "../config/kiroIdentity.ts";
import { createHash } from "node:crypto";
import { v4 as uuidv4 } from "uuid";
import { refreshKiroToken } from "../services/tokenRefresh.ts";
import {
  isExternalIdpAuthMethod,
  KIRO_EXTERNAL_IDP_TOKEN_TYPE_HEADER,
  KIRO_EXTERNAL_IDP_TOKEN_TYPE_VALUE,
} from "../services/kiroExternalIdp.ts";
import { splitInlineThinking, type KiroThinkingState } from "./kiroThinking.ts";
import { ByteQueue, parseEventFrame } from "./kiro/eventstream.ts";
import {
  KIRO_CAPACITY_REASON,
  KIRO_CONTENT_EVENTS,
  KIRO_DEFAULT_CONTEXT_WINDOW,
  KIRO_INCOMPLETE_ANSWER,
  kiroAnswerStream,
  kiroRefusalStopDetails,
  kiroStreamErrorOf,
  readKiroClientLimits,
  readKiroStopMetadata,
  type KiroClientLimits,
  type KiroStreamError,
} from "./kiro/answer.ts";
import { createOpenAIAnswerWriter } from "./kiro/openaiAnswer.ts";
import {
  findKiroProfileArn,
  kiroRuntimeHost,
  resolveKiroRuntimeRegion,
} from "../services/kiroRegion.ts";
import { FORMATS } from "../translator/formats.ts";
import {
  createClaudeAnswerWriter,
  kiroClaudeRefusalAnswer,
} from "../translator/response/kiro-to-claude.ts";
import { estimateRequestInputTokens } from "../config/claudeTokens.ts";
import { isContextOverflowText, promptTooLongMessage } from "../utils/contextOverflowError.ts";
import { getModelContextLimit } from "../../src/lib/modelCapabilities.ts";

export {
  kiroFinishReason,
  kiroRefusalStopDetails,
  kiroStreamErrorOf,
  readKiroStopMetadata,
  type KiroClientLimits,
  type KiroStreamError,
} from "./kiro/answer.ts";

type JsonRecord = Record<string, unknown>;

/**
 * The format the answer is written in: Anthropic events for a Claude client's request that the
 * Claude translator built (`_answerFormat`, never sent to Kiro), OpenAI chunks for every other
 * request (and for a caller that names no client format).
 */
function kiroAnswerFormat(body: unknown, clientResponseFormat: unknown): string {
  return (body as JsonRecord | null | undefined)?._answerFormat === FORMATS.CLAUDE &&
    clientResponseFormat === FORMATS.CLAUDE
    ? FORMATS.CLAUDE
    : FORMATS.OPENAI;
}

/**
 * Kiro's "the input is too long" (HTTP 400 `Input is too long.` /
 * CONTENT_LENGTH_EXCEEDS_THRESHOLD, or the same words in an exception before any content) as
 * Anthropic's own sentence with the token numbers, for a Claude client: Claude Code compacts the
 * conversation by itself when it reads "prompt is too long: N tokens > M maximum". Kiro names no
 * numbers; N is the request's estimate (as message_start reports it), at least one more than the
 * model's window M, since Kiro said it does not fit. Any other response is returned as it is.
 */
async function kiroContextOverflowForClaude(
  response: Response,
  body: unknown,
  model: string
): Promise<Response> {
  if (response.ok || (response.status !== 400 && response.status !== 413)) return response;
  const text = await response
    .clone()
    .text()
    .catch(() => "");
  if (!isContextOverflowText(text) || /prompt is too long: \d+ tokens > \d+ maximum/.test(text)) {
    return response;
  }
  await response.body?.cancel().catch(() => {});
  const limit = getModelContextLimit("kiro", model) || KIRO_DEFAULT_CONTEXT_WINDOW;
  const estimate = estimateRequestInputTokens(body, model, "kiro");
  const message = promptTooLongMessage(Math.max(estimate, limit + 1), limit);
  return new Response(
    JSON.stringify({ type: "error", error: { type: "invalid_request_error", message } }),
    { status: 400, headers: { "Content-Type": "application/json" } }
  );
}

/**
 * Kiro's HTTP error for a model without room (`reason: INSUFFICIENT_MODEL_CAPACITY`, sent with
 * 429) as a 529 overload, so the core tries another account or step without marking this
 * account as rate limited. Any other response is returned as it is.
 */
export async function kiroCapacityErrorAsOverload(response: Response): Promise<Response> {
  if (response.ok || response.status === 529) return response;
  const text = await response
    .clone()
    .text()
    .catch(() => "");
  if (!text.toUpperCase().includes(KIRO_CAPACITY_REASON)) return response;
  let message = "";
  try {
    const parsed = JSON.parse(text) as JsonRecord;
    message = typeof parsed?.message === "string" ? parsed.message : "";
  } catch {
    // Not JSON: the fixed message below is used.
  }
  await response.body?.cancel().catch(() => {});
  const error = kiroStreamErrorOf("ThrottlingException", message, KIRO_CAPACITY_REASON);
  return new Response(JSON.stringify({ message: error.message, reason: error.code }), {
    status: error.status,
    headers: { "Content-Type": "application/json" },
  });
}

function kiroHistoryEntries(body: unknown): JsonRecord[] {
  const state = (body as JsonRecord | null | undefined)?.conversationState as
    JsonRecord | undefined;
  return Array.isArray(state?.history) ? (state.history as JsonRecord[]) : [];
}

/** True when the request sends earlier thinking back (assistantResponseMessage.reasoningContent). */
export function kiroHistoryHasReasoning(body: unknown): boolean {
  return kiroHistoryEntries(body).some(
    (h) => !!(h?.assistantResponseMessage as JsonRecord | undefined)?.reasoningContent
  );
}

/** Remove earlier thinking from the history (in place). */
export function stripKiroHistoryReasoning(body: unknown): void {
  for (const h of kiroHistoryEntries(body)) {
    const msg = h?.assistantResponseMessage as JsonRecord | undefined;
    if (msg && "reasoningContent" in msg) delete msg.reasoningContent;
  }
}

/**
 * The model to answer with when Kiro's model refuses a request outright. Kiro's own message says
 * "Please select a different model": the newest Claude models carry extra safeguards that refuse
 * some ordinary agent requests (for example Claude Code's auto-mode safety check, which asks for
 * a `<thinking>` section), while the model one step below answers them. Empty = no fallback.
 * `TROUTEAI_KIRO_REFUSAL_FALLBACK=0` switches this off (the refusal is then passed on as is).
 */
const KIRO_REFUSAL_FALLBACK: Record<string, string> = {
  "claude-opus-5.5": "claude-opus-4.8",
  "claude-opus-5": "claude-opus-4.8",
  "claude-sonnet-5.5": "claude-sonnet-5",
};

export function kiroRefusalFallbackModel(modelId: string): string {
  if (process.env.TROUTEAI_KIRO_REFUSAL_FALLBACK === "0") return "";
  return KIRO_REFUSAL_FALLBACK[modelId] || "";
}

function kiroCurrentModelId(body: Record<string, unknown> | undefined): string {
  const modelId = kiroCurrentUserMessage(body).modelId;
  return typeof modelId === "string" ? modelId : "";
}

/**
 * A Kiro answer that failed before any content (an EventStream exception first, or a stream
 * that ended with no answer and no stop reason) as a plain HTTP error in Kiro's own JSON shape,
 * so the request goes through the normal error path (retry, other account, next combo step)
 * instead of reaching the client as an empty 200 stream. Null when the answer started fine.
 */
function kiroFailureBeforeContent(
  peeked: { exception: KiroStreamError | null; empty: boolean },
  modelId: string,
  log?: ExecutorLog | null
): Response | null {
  const error = peeked.exception
    ? peeked.exception
    : peeked.empty
      ? { ...KIRO_INCOMPLETE_ANSWER, message: "Kiro ended the stream without an answer" }
      : null;
  if (!error) return null;
  log?.warn?.("KIRO", `${modelId} failed before answering: ${error.code} ${error.message}`);
  return new Response(JSON.stringify({ message: error.message, reason: error.code }), {
    status: error.status,
    headers: { "Content-Type": "application/json" },
  });
}

/**
 * The SSE answer for a refusal with no output: an empty turn that stops with "content_filter"
 * (OpenAI chunks), or with `stop_reason: "refusal"` (Anthropic events for `answerFormat`
 * claude).
 */
function kiroRefusalSseResponse(
  model: string,
  category = "",
  explanation = "",
  answerFormat: string = FORMATS.OPENAI
): Response {
  const stopDetails = kiroRefusalStopDetails(category, explanation);
  let text: string;
  if (answerFormat === FORMATS.CLAUDE) {
    text = kiroClaudeRefusalAnswer(model, stopDetails);
  } else {
    const base = {
      id: `chatcmpl-${Date.now()}`,
      object: "chat.completion.chunk",
      created: Math.floor(Date.now() / 1000),
      model,
    };
    const frames = [
      { ...base, choices: [{ index: 0, delta: { role: "assistant" }, finish_reason: null }] },
      {
        ...base,
        choices: [
          {
            index: 0,
            delta: {},
            finish_reason: "content_filter",
            stop_details: stopDetails,
          },
        ],
      },
    ];
    text = frames.map((f) => `data: ${JSON.stringify(f)}\n\n`).join("") + "data: [DONE]\n\n";
  }
  return new Response(text, {
    status: 200,
    headers: {
      "Content-Type": "text/event-stream",
      "Cache-Control": "no-cache",
      Connection: "keep-alive",
    },
  });
}

function kiroCurrentUserMessage(body: Record<string, unknown> | undefined): JsonRecord {
  const state = body?.conversationState as JsonRecord | undefined;
  const current = state?.currentMessage as JsonRecord | undefined;
  return (current?.userInputMessage as JsonRecord | undefined) || {};
}

function kiroThinkingDirectiveSent(body: Record<string, unknown> | undefined): boolean {
  const content = kiroCurrentUserMessage(body).content;
  return typeof content === "string" && content.includes("<thinking_mode>enabled</thinking_mode>");
}

const KIRO_THINKING_DIRECTIVE_LINE =
  /^<thinking_mode>enabled<\/thinking_mode>(?:<max_thinking_length>\d+<\/max_thinking_length>)?\n\n/;

/** A copy of the request whose current message no longer starts with the thinking directive. */
function kiroBodyWithoutThinkingDirective(
  body: Record<string, unknown> | undefined
): Record<string, unknown> {
  const copy = JSON.parse(JSON.stringify(body || {})) as Record<string, unknown>;
  const user = kiroCurrentUserMessage(copy);
  if (typeof user.content === "string") {
    user.content = user.content.replace(KIRO_THINKING_DIRECTIVE_LINE, "");
  }
  return copy;
}

function kiroBodyWithModel(
  body: Record<string, unknown> | undefined,
  fromModelId: string,
  toModelId: string
): string {
  return JSON.stringify(body)
    .split(`"modelId":${JSON.stringify(fromModelId)}`)
    .join(`"modelId":${JSON.stringify(toModelId)}`);
}

// Helper prompts that a model refused for REASONING_EXTRACTION, kept in memory for a while.
// Only single-shot requests without tools and history qualify (Claude Code's auto-mode safety
// check is one): their first 4 KB is the helper's own fixed instruction text, so the key never
// matches a normal conversation, whose requests always carry tools or history.
const KIRO_HELPER_REFUSAL_TTL_MS = 30 * 60_000;
const KIRO_HELPER_REFUSAL_MAX = 200;
const kiroHelperRefusals = new Map<string, number>();

/** The text of a history that is only [system turn, "(empty)"], else null. */
function kiroSplitSystemTurnText(history: unknown): string | null {
  if (!Array.isArray(history) || history.length !== 2) return null;
  const user = (history[0] as JsonRecord | undefined)?.userInputMessage as JsonRecord | undefined;
  const answer = (history[1] as JsonRecord | undefined)?.assistantResponseMessage as
    JsonRecord | undefined;
  if (!user || typeof user.content !== "string" || user.userInputMessageContext) return null;
  if (!answer || answer.content !== "(empty)" || answer.toolUses) return null;
  return user.content;
}

export function kiroHelperPromptKey(body: Record<string, unknown> | undefined): string {
  const state = body?.conversationState as JsonRecord | undefined;
  const history = state?.history;
  // A helper's system prompt is its own first turn ("(empty)" answer after it, see
  // splitSystemTurn in openai-to-kiro.ts); any other history means a real conversation.
  const systemTurn = kiroSplitSystemTurnText(history);
  if (Array.isArray(history) && history.length > 0 && systemTurn === null) return "";
  const user = kiroCurrentUserMessage(body);
  const context = user.userInputMessageContext as JsonRecord | undefined;
  if (Array.isArray(context?.tools) && context.tools.length > 0) return "";
  if (Array.isArray(context?.toolResults) && context.toolResults.length > 0) return "";
  // The request builder puts per-request lines first (the current time, a thinking directive).
  const content =
    systemTurn ??
    (typeof user.content === "string" ? user.content : "")
      .replace(/^(?:\[Context: Current time is [^\]\n]*\]|<thinking_mode>[^\n]*)\n\n/, "")
      .replace(/^(?:\[Context: Current time is [^\]\n]*\]|<thinking_mode>[^\n]*)\n\n/, "");
  const modelId = typeof user.modelId === "string" ? user.modelId : "";
  if (content.length < 4096 || !modelId) return "";
  return createHash("sha256")
    .update(modelId)
    .update("\n")
    .update(content.slice(0, 4096))
    .digest("hex");
}

function kiroHelperRefusalRemembered(key: string): boolean {
  const until = kiroHelperRefusals.get(key);
  if (!until) return false;
  if (until > Date.now()) return true;
  kiroHelperRefusals.delete(key);
  return false;
}

function rememberKiroHelperRefusal(key: string): void {
  if (kiroHelperRefusals.size >= KIRO_HELPER_REFUSAL_MAX) {
    const oldest = kiroHelperRefusals.keys().next().value;
    if (oldest !== undefined) kiroHelperRefusals.delete(oldest);
  }
  kiroHelperRefusals.set(key, Date.now() + KIRO_HELPER_REFUSAL_TTL_MS);
}

function forgetKiroHelperRefusal(key: string): void {
  kiroHelperRefusals.delete(key);
}

const KIRO_PEEK_LIMIT_BYTES = 256 * 1024;
// Thinking is held back until it is clear an answer follows (a refusal can come after it). A
// thinking block of 60 000 characters in Kiro's small frames fits; a longer one streams on.
const KIRO_THINKING_HOLD_LIMIT_BYTES = 1024 * 1024;

/**
 * Read the start of a Kiro answer until it is clear whether the model refused before writing
 * anything. Returns the verdict and a Response that replays the bytes already read, so nothing
 * is lost. Thinking (reasoning frames, and with `inlineThinking` a leading `<thinking>` text) is
 * not an answer yet: it is held until text, a tool call or the stop follows, because Kiro can
 * refuse after the thinking. `afterThinking` says a refusal came after held thinking.
 */
export async function peekKiroRefusal(
  response: Response,
  opts: { inlineThinking?: boolean } = {}
): Promise<{
  refused: boolean;
  category: string;
  explanation: string;
  // An EventStream exception before any content, or a stream that ended with no answer at all:
  // the request failed before the client saw anything, so it can go to another account.
  exception: KiroStreamError | null;
  empty: boolean;
  afterThinking: boolean;
  response: Response;
}> {
  if (!response.body) {
    return {
      refused: false,
      category: "",
      explanation: "",
      exception: null,
      empty: false,
      afterThinking: false,
      response,
    };
  }
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  const queue = new ByteQueue();
  let total = 0;
  let refused = false;
  let category = "";
  let explanation = "";
  let exception: KiroStreamError | null = null;
  let decided = false;
  let ended = false;
  let heldThinking = false;
  const inline: KiroThinkingState | null = opts.inlineThinking
    ? { thinkingMode: false, pendingTag: "" }
    : null;
  try {
    while (
      !decided &&
      total < (heldThinking ? KIRO_THINKING_HOLD_LIMIT_BYTES : KIRO_PEEK_LIMIT_BYTES)
    ) {
      const { done, value } = await reader.read();
      if (done) {
        ended = true;
        break;
      }
      if (!value) continue;
      chunks.push(value);
      total += value.length;
      queue.push(value);
      while (queue.length >= 16) {
        const len = queue.peekUint32BE(0);
        if (!len || len < 16 || len > queue.length) break;
        const frame = queue.read(len);
        if (!frame) break;
        const event = parseEventFrame(frame);
        if (!event) continue;
        const type = event.headers[":event-type"] || "";
        const messageType = event.headers[":message-type"] || "";
        if (messageType === "exception" || messageType === "error") {
          // After held thinking the stream goes on as it always did: the stream step logs the
          // exception and sends it to the client as an error.
          if (heldThinking) {
            decided = true;
            break;
          }
          const p = event.payload as JsonRecord | undefined;
          const text =
            typeof p?.message === "string" ? p.message : event.headers[":error-message"] || "";
          exception = kiroStreamErrorOf(
            event.headers[":exception-type"] || event.headers[":error-code"] || "",
            text,
            p?.reason
          );
          decided = true;
          break;
        }
        if (type === "reasoningContentEvent") {
          heldThinking = true;
          continue;
        }
        if (type === "assistantResponseEvent" && inline) {
          const content = typeof event.payload?.content === "string" ? event.payload.content : "";
          let answerText = false;
          splitInlineThinking(
            inline,
            content,
            (text) => {
              if (text.trim() !== "") answerText = true;
            },
            (reasoning) => {
              if (reasoning) heldThinking = true;
            }
          );
          if (!answerText) continue;
        }
        if (KIRO_CONTENT_EVENTS.has(type)) {
          decided = true;
          break;
        }
        if (type === "metadataEvent") {
          const meta = readKiroStopMetadata(event.payload);
          if (meta) {
            decided = true;
            refused = meta.refused;
            category = meta.category;
            explanation = meta.explanation;
            break;
          }
        }
      }
    }
  } catch (error) {
    await reader.cancel().catch(() => {});
    throw error;
  }
  // A stream that ends after held thinking with no stop is a cut-off answer, which the stream
  // step reports as one (not an empty answer).
  const empty = ended && !decided && !heldThinking;

  // The caller cancels this replay when it asks another model or reports the failure.
  let index = 0;
  const replay = new ReadableStream<Uint8Array>({
    async pull(controller) {
      if (index < chunks.length) {
        controller.enqueue(chunks[index++]);
        return;
      }
      if (ended) {
        controller.close();
        return;
      }
      try {
        const { done, value } = await reader.read();
        if (done) controller.close();
        else if (value) controller.enqueue(value);
      } catch (error) {
        controller.error(error);
      }
    },
    cancel(reason) {
      return reader.cancel(reason).catch(() => {});
    },
  });
  return {
    refused,
    category,
    explanation,
    exception,
    empty,
    afterThinking: refused && heldThinking,
    response: new Response(replay, {
      status: response.status,
      statusText: response.statusText,
      headers: response.headers,
    }),
  };
}

/**
 * Resolve the RUNTIME AWS region for a Kiro/CodeWhisperer connection.
 *
 * The runtime region is the region of the Amazon Q Developer profile (embedded in the
 * profileArn — always us-east-1 or eu-central-1), NOT the IAM Identity Center / OIDC token
 * region. An enterprise IdC instance may live in eu-north-1 (or any region), but the Q Developer
 * profile that serves generateAssistantResponse only exists in us-east-1 / eu-central-1, so a
 * runtime call must target the profileArn's region — routing to q.{idcRegion}.amazonaws.com
 * (a host that does not exist) is what caused "no limits + 502 on every request". Delegates to
 * the shared resolver (profileArn region → valid stored profile region → us-east-1). The IdC
 * token region is used only for oidc.{region} token mint/refresh, elsewhere.
 */
export function resolveKiroRegion(
  credentials: { providerSpecificData?: unknown } | null | undefined
): string {
  return resolveKiroRuntimeRegion(
    (credentials?.providerSpecificData || {}) as { region?: unknown; profileArn?: unknown }
  );
}

// Re-exported from the shared region module so existing importers (and tests) that pull
// kiroRuntimeHost from this executor keep working.
export { kiroRuntimeHost };

/**
 * KiroExecutor - Executor for Kiro AI (AWS CodeWhisperer)
 * Uses AWS CodeWhisperer streaming API with AWS EventStream binary format
 */
export class KiroExecutor extends BaseExecutor {
  constructor(providerId = "kiro") {
    super(providerId, PROVIDERS[providerId] || PROVIDERS.kiro);
  }

  buildHeaders(credentials: ProviderCredentials, stream = true) {
    void stream;
    const authMethod =
      typeof credentials.providerSpecificData?.authMethod === "string"
        ? credentials.providerSpecificData.authMethod
        : undefined;
    const isApiKey = authMethod === "api_key";
    const token = isApiKey
      ? credentials.apiKey || credentials.accessToken
      : credentials.accessToken;

    const headers = {
      ...this.config.headers,
      // Kiro refuses requests without a current KiroIDE version in User-Agent (403 "This
      // version of Kiro is no longer supported").
      ...getKiroUserAgentHeaders(
        "streaming",
        getKiroMachineId(credentials.providerSpecificData, token)
      ),
      // Kiro IDE sends these on its chat client too: agent mode, and no use of the content
      // for service improvement (its setting when content collection is off).
      "x-amzn-kiro-agent-mode": "vibe",
      "x-amzn-codewhisperer-optout": "true",
      "Amz-Sdk-Request": "attempt=1; max=3",
      "Amz-Sdk-Invocation-Id": uuidv4(),
      "x-amzn-bedrock-cache-control": "enable",
      "anthropic-beta": "prompt-caching-2024-07-31",
    };

    if (token) {
      headers["Authorization"] = `Bearer ${token}`;
      // Long-lived Kiro/CodeWhisperer API keys authenticate with `tokentype: API_KEY`.
      if (isApiKey) headers["tokentype"] = "API_KEY";

      // Enterprise / Microsoft Entra "Your organization" (external_idp) logins send an
      // org-IdP-issued access token. CodeWhisperer only binds it to the Amazon Q Developer
      // profile when the request carries `TokenType: EXTERNAL_IDP`; without it every call
      // returns `ValidationException: Invalid ARN <clientId>` (the service falls back to the
      // token's client id as the resource ARN). AWS SSO (Builder ID / IDC) and social tokens
      // must NOT send this header, so it is gated on the persisted authMethod.
      if (isExternalIdpAuthMethod(authMethod)) {
        headers[KIRO_EXTERNAL_IDP_TOKEN_TYPE_HEADER] = KIRO_EXTERNAL_IDP_TOKEN_TYPE_VALUE;
      }
    }

    return headers;
  }

  transformRequest(model: string, body: unknown, stream: boolean, credentials: unknown): unknown {
    void stream;
    void credentials;
    const b = body as Record<string, unknown>;

    // Kiro API is strict and rejects any unknown top-level fields (like 'tools', 'stream', 'model', etc.)
    // We only preserve the fields specifically built by the openai-to-kiro translator.
    const kiroPayload: Record<string, unknown> = {};
    if (b.conversationState !== undefined) kiroPayload.conversationState = b.conversationState;
    if (b.profileArn !== undefined) kiroPayload.profileArn = b.profileArn;
    if (b.inferenceConfig !== undefined) kiroPayload.inferenceConfig = b.inferenceConfig;
    // Thinking control: `additionalModelRequestFields` ({output_config.effort,
    // thinking:{type:"adaptive"}, max_tokens}) is a recognized top-level field on
    // GenerateAssistantResponse — it steers adaptive reasoning. Built by the
    // openai-to-kiro translator only when the request asked for thinking.
    if (b.additionalModelRequestFields !== undefined)
      kiroPayload.additionalModelRequestFields = b.additionalModelRequestFields;

    // Fallback: if somehow conversationState isn't there, return the rest without model
    // (for backward compatibility if something else bypasses the translator)
    if (!kiroPayload.conversationState) {
      const { model: _model, ...rest } = b;
      return rest;
    }

    return kiroPayload;
  }

  /**
   * The profileArn for this request. Current Kiro clients must send one on every call (400
   * "profileArn is required for this request."). Order: the stored profile, else the account's
   * profile from ListAvailableProfiles (looked up once per account and kept in memory, see
   * findKiroProfileArn), else Kiro IDE's fixed Builder ID / social profile.
   *
   * The looked-up profile is NOT written to the connection: one Q Developer profile is shared by
   * every account of an organization, and the Kiro import routes match an existing connection by
   * profileArn (findKiroConnectionByIdentity), so a stored shared profile would make a later
   * import overwrite another account.
   */
  async resolveRequestProfileArn(credentials: ProviderCredentials): Promise<string | undefined> {
    const psd = (credentials.providerSpecificData || {}) as Record<string, unknown>;
    const stored = typeof psd.profileArn === "string" ? psd.profileArn.trim() : "";
    if (stored) return stored;

    const isApiKey = psd.authMethod === "api_key";
    const found = isApiKey
      ? undefined
      : await findKiroProfileArn(credentials.accessToken, psd, {
          cacheKey: typeof credentials.connectionId === "string" ? credentials.connectionId : null,
        });
    return found || resolveKiroProfileArn(psd);
  }

  /**
   * Custom execute for Kiro - handles AWS EventStream binary response
   */
  async execute({
    model,
    body,
    stream,
    credentials,
    signal,
    log,
    upstreamExtraHeaders,
    clientResponseFormat,
  }: ExecuteInput) {
    const profileArn = await this.resolveRequestProfileArn(credentials);
    // Route to the region-specific CodeWhisperer/Amazon Q endpoint. Enterprise IAM Identity
    // Center accounts (e.g. eu-central-1) are rejected by the default us-east-1 host; only the
    // regional endpoint accepts the region-bound token + profileArn. The region follows the
    // profile actually sent.
    const psd = (credentials.providerSpecificData || {}) as { region?: unknown };
    const region = resolveKiroRuntimeRegion({ region: psd.region, profileArn });
    const url = `${kiroRuntimeHost(region)}/generateAssistantResponse`;
    const headers = this.buildHeaders(credentials, stream);
    mergeUpstreamExtraHeaders(headers, upstreamExtraHeaders);
    const transformedBody = (await this.transformRequest(model, body, stream, credentials)) as
      Record<string, unknown> | undefined;
    if (profileArn && transformedBody?.conversationState) transformedBody.profileArn = profileArn;
    // Anthropic events for a request the Claude translator built, OpenAI chunks otherwise.
    const answerFormat = kiroAnswerFormat(body, clientResponseFormat);
    // A failure before any content goes back as an HTTP error (retry, other account, next combo
    // step); a Claude client reads a too-long input in Anthropic's own words.
    const failure = (failed: Response) =>
      answerFormat === FORMATS.CLAUDE
        ? kiroContextOverflowForClaude(failed, transformedBody, model)
        : Promise.resolve(failed);

    // A helper prompt (no tools, no history) that this model refused a moment ago for asking
    // it to write out its reasoning will be refused again: go to the fallback model directly
    // and save the refused round trip (about 5 s and a full prompt of credits each time).
    const helperKey = kiroHelperPromptKey(transformedBody);
    const knownRefusalFallback =
      helperKey && kiroHelperRefusalRemembered(helperKey)
        ? kiroRefusalFallbackModel(kiroCurrentModelId(transformedBody))
        : "";
    if (knownRefusalFallback) {
      const direct = await fetch(url, {
        method: "POST",
        headers,
        body: kiroBodyWithModel(
          transformedBody,
          kiroCurrentModelId(transformedBody),
          knownRefusalFallback
        ),
        signal,
      });
      if (direct.ok) {
        const tbDirect = transformedBody as Record<string, unknown>;
        const peekedDirect = await peekKiroRefusal(direct);
        const failedDirect = kiroFailureBeforeContent(peekedDirect, knownRefusalFallback, log);
        if (failedDirect) {
          await peekedDirect.response.body?.cancel().catch(() => {});
          return { response: await failure(failedDirect), url, headers, transformedBody };
        }
        // The answer comes from the fallback model, and says so (as the real API's `model`).
        const directResponse = this.transformEventStreamToSSE(
          peekedDirect.response,
          knownRefusalFallback,
          {
            thinkingExpected: kiroThinkingDirectiveSent(tbDirect),
            limits: readKiroClientLimits(body),
            answerFormat,
          }
        );
        directResponse.headers.set("x-trouteai-answering-model", knownRefusalFallback);
        return { response: directResponse, url, headers, transformedBody };
      }
      await direct.body?.cancel().catch(() => {});
      forgetKiroHelperRefusal(helperKey);
    }

    let response = await fetch(url, {
      method: "POST",
      headers,
      body: JSON.stringify(transformedBody),
      signal,
    });

    // Earlier thinking whose signature Kiro did not issue (for example one written by another
    // provider of a combo) gets 400 THINKING_SIGNATURE_INVALID. Send once more without it.
    if (response.status === 400 && kiroHistoryHasReasoning(transformedBody)) {
      const errorText = await response
        .clone()
        .text()
        .catch(() => "");
      if (errorText.includes("THINKING_SIGNATURE_INVALID")) {
        await response.body?.cancel().catch(() => {});
        stripKiroHistoryReasoning(transformedBody);
        log?.warn?.(
          "KIRO",
          "Kiro did not accept the signature of earlier thinking; sending the request without it"
        );
        response = await fetch(url, {
          method: "POST",
          headers,
          body: JSON.stringify(transformedBody),
          signal,
        });
      }
    }

    if (!response.ok) {
      response = await failure(await kiroCapacityErrorAsOverload(response));
      return { response, url, headers, transformedBody };
    }

    // A refusal before any output ("The selected model cannot continue this conversation.
    // Please select a different model"): ask the fallback model once, as Kiro suggests. Without
    // a fallback (or when it cannot be asked) the refusal goes to the client as a refusal stop.
    const sentModelId = kiroCurrentModelId(transformedBody);
    const fallbackModelId = kiroRefusalFallbackModel(sentModelId);
    // The model named in the answer: the fallback model when it answered (as the Messages API
    // reports the model that produced the message), else the requested one.
    let answeringModel = model;
    let sentBody = transformedBody;
    let peeked = await peekKiroRefusal(response, {
      inlineThinking: kiroThinkingDirectiveSent(transformedBody),
    });
    response = peeked.response;
    const failedBeforeContent = kiroFailureBeforeContent(peeked, sentModelId, log);
    if (failedBeforeContent) {
      await response.body?.cancel().catch(() => {});
      return { response: await failure(failedBeforeContent), url, headers, transformedBody };
    }
    // A refusal that came after the model's thinking. Only one kind is the gateway's own doing:
    // REASONING_EXTRACTION of a request that carried TRouteAI's thinking directive (which asks
    // the model to write its reasoning out). That one is asked once more of the same model
    // without the directive; the refused attempt's thinking was held back and is dropped, so
    // its signature never reaches the client. If that ask is refused too, the fallback model
    // below is asked. Any other refusal after thinking goes to the client unchanged.
    const refusedAfterThinking = peeked.refused && peeked.afterThinking;
    let askedWithoutDirective = false;
    if (
      refusedAfterThinking &&
      peeked.category === "REASONING_EXTRACTION" &&
      kiroThinkingDirectiveSent(transformedBody)
    ) {
      await response.body?.cancel().catch(() => {});
      log?.warn?.(
        "KIRO",
        `${sentModelId} refused this request after its thinking (REASONING_EXTRACTION); asking once more without the thinking directive`
      );
      const plainBody = kiroBodyWithoutThinkingDirective(transformedBody);
      const again = await fetch(url, {
        method: "POST",
        headers,
        body: JSON.stringify(plainBody),
        signal,
      });
      sentBody = plainBody;
      askedWithoutDirective = true;
      if (!again.ok) {
        // The ask could not be made (a limit, for example): go on to the fallback model as after
        // a refused ask; without one the answer stays the refusal.
        await again.body?.cancel().catch(() => {});
        log?.warn?.("KIRO", `${sentModelId} could not be asked once more (${again.status})`);
        if (!fallbackModelId) {
          return {
            response: kiroRefusalSseResponse(
              model,
              peeked.category,
              peeked.explanation,
              answerFormat
            ),
            url,
            headers,
            transformedBody,
          };
        }
      } else {
        peeked = await peekKiroRefusal(again);
        response = peeked.response;
        const failedAgain = kiroFailureBeforeContent(peeked, sentModelId, log);
        if (failedAgain) {
          await response.body?.cancel().catch(() => {});
          return { response: await failure(failedAgain), url, headers, transformedBody: sentBody };
        }
      }
    }
    if (fallbackModelId && peeked.refused && (!refusedAfterThinking || askedWithoutDirective)) {
      await response.body?.cancel().catch(() => {});
      log?.warn?.(
        "KIRO",
        `${sentModelId} refused this request (${peeked.category || "content filtered"}); asking ${fallbackModelId} instead`
      );
      if (helperKey && peeked.category === "REASONING_EXTRACTION") {
        rememberKiroHelperRefusal(helperKey);
      }
      const retry = await fetch(url, {
        method: "POST",
        headers,
        body: kiroBodyWithModel(sentBody, sentModelId, fallbackModelId),
        signal,
      });
      if (retry.ok) {
        response = retry;
        answeringModel = fallbackModelId;
      } else {
        // The fallback could not be asked (limit, model not on this plan, ...): the answer
        // stays what Kiro gave, a refusal. It must not become an error or a second charge.
        await retry.body?.cancel().catch(() => {});
        return {
          response: kiroRefusalSseResponse(
            model,
            peeked.category,
            peeked.explanation,
            answerFormat
          ),
          url,
          headers,
          transformedBody,
        };
      }
    }

    // For Kiro, we need to transform the binary EventStream to SSE.
    //
    // When the user enabled thinking, Claude on Kiro streams its reasoning
    // **inline** as `<thinking>…</thinking>` blocks inside
    // `assistantResponseEvent.content` rather than as separate
    // `reasoningContentEvent` frames. We pass a hint so the transform stream
    // can split that inline reasoning out.
    const thinkingExpected = kiroThinkingDirectiveSent(sentBody as Record<string, unknown>);
    const transformedResponse = this.transformEventStreamToSSE(response, answeringModel, {
      thinkingExpected,
      limits: readKiroClientLimits(body),
      answerFormat,
    });
    if (answeringModel !== model) {
      transformedResponse.headers.set("x-trouteai-answering-model", answeringModel);
    }

    return { response: transformedResponse, url, headers, transformedBody: sentBody };
  }

  /**
   * Transform AWS EventStream binary response to SSE text stream: Kiro's answer read with Kiro's
   * rules once (kiro/answer.ts), written as OpenAI chunks (kiro/openaiAnswer.ts) or, for a
   * request the Claude translator built, as Anthropic Messages events
   * (translator/response/kiro-to-claude.ts).
   *
   * @param response        Upstream raw fetch response (binary EventStream).
   * @param model           Logical model id (named in the answer).
   * @param opts.thinkingExpected  When true, scan inbound
   *   `assistantResponseEvent.content` for inline `<thinking>…</thinking>`
   *   blocks and split them into reasoning. Required for Claude on Kiro when
   *   `<thinking_mode>enabled</thinking_mode>` is in the prompt, because Kiro
   *   streams reasoning inline rather than as separate `reasoningContentEvent` frames.
   * @param opts.limits     The client's stop sequences and max_tokens.
   * @param opts.answerFormat  "claude" for Anthropic events, else OpenAI chunks.
   */
  transformEventStreamToSSE(
    response: Response,
    model: string,
    opts: {
      thinkingExpected?: boolean;
      limits?: KiroClientLimits | null;
      answerFormat?: string;
    } = {}
  ) {
    const writer =
      opts.answerFormat === FORMATS.CLAUDE ? createClaudeAnswerWriter : createOpenAIAnswerWriter;
    const transformedStream = kiroAnswerStream(response, model, opts, writer);

    return new Response(transformedStream, {
      status: response.status,
      statusText: response.statusText,
      headers: {
        "Content-Type": "text/event-stream",
        "Cache-Control": "no-cache",
        Connection: "keep-alive",
      },
    });
  }

  async refreshCredentials(credentials: ProviderCredentials, log?: ExecutorLog | null) {
    if (credentials.providerSpecificData?.authMethod === "api_key") return null;
    if (!credentials.refreshToken) return null;

    try {
      // Use centralized refreshKiroToken function (handles both AWS SSO OIDC and Social Auth)
      const result = await refreshKiroToken(
        credentials.refreshToken,
        credentials.providerSpecificData,
        log
      );

      if (!result || result.error) return result;

      // If client was re-registered (expired/invalid clientId/clientSecret after DB import,
      // TTL expiry, or browser conflict), update providerSpecificData with new credentials.
      if (result._newClientId) {
        const updatedPsd = {
          ...(credentials.providerSpecificData || {}),
          clientId: result._newClientId,
          clientSecret: result._newClientSecret,
          clientSecretExpiresAt: result._newClientSecretExpiresAt,
        };
        return {
          accessToken: result.accessToken,
          refreshToken: result.refreshToken,
          expiresIn: result.expiresIn,
          providerSpecificData: updatedPsd,
        };
      }

      return result;
    } catch (error) {
      const err = error instanceof Error ? error : new Error(String(error));
      log?.error?.("TOKEN", `Kiro refresh error: ${err.message}`);
      return null;
    }
  }
}

export default KiroExecutor;
