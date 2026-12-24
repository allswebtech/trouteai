// Check that the direct Claude Messages -> Kiro request translator
// (open-sse/translator/request/claude-to-kiro.ts) sends Kiro the same payload as the old two-step
// path (claude-to-openai.ts, then openai-to-kiro.ts, chosen with TROUTEAI_KIRO_CLAUDE_DIRECT=0),
// apart from the intended differences R1..R7 below, and that every Claude Code request feature
// reaches Kiro as it should. Each payload pair is compared as JSON after the rules; any other
// difference fails and names the JSON path of the first one. Parts: explicit fixtures, a request
// shaped like Claude Code's, the same conversation built turn by turn (prompt-cache prefix), a
// seeded random corpus, and captured requests when KIRO_CLAUDE_CAPTURES names a JSON file (or a
// folder of them) holding [{model, body}]. Fake data only; no network. Run from the repository
// root (or: sh tests/checks/run.sh check-kiro-claude-request.mts):
// DATA_DIR=$(mktemp -d) npx tsx --tsconfig tsconfig.json tests/checks/check-kiro-claude-request.mts
// KIRO_CLAUDE_SEED and KIRO_CLAUDE_CORPUS change the corpus seed and size.
//
// The intended differences, each applied only where its condition holds:
//   R1 `_answerFormat: "claude"` is on the direct payload only.
//   R2 `_clientLimits.maxTokens` is the client's max_tokens on the direct path (Math.floor, and 1
//      for a value below 1, as on the old path); the old path put adjustMaxTokens(body) there
//      (32000 when tools are present). Kiro's own max-token fields (inferenceConfig.maxTokens,
//      additionalModelRequestFields.max_tokens) stay equal.
//   R3 a tool_result with `is_error: true` reaches Kiro with status "error" on the direct path and
//      "success" on the old one (only those results); so does the result of a call the client sent
//      no result for (INTERRUPTED_TOOL_RESULT), which both paths word the same. Such a result that
//      goes as text (no tool use of the turn before it) has a "[tool_error: true]" line after its
//      header on the direct path only (and the conversation id may differ with that text).
//      (Kept for older trees: the old path's OpenAI step now marks a failed or filled-in result,
//      and its Kiro step turns the marker into status "error", so both paths send the same.)
//   R4 adaptive thinking whose output_config.effort is missing (or empty, or not a string), on a
//      model id that names no effort: the direct path asks for "high", so it is compared with the
//      old path given the same body plus output_config.effort "high" (what Claude Code sends).
//      An unknown effort value gets no thinking on both paths. With an effort suffix in the model
//      id nothing may differ.
//   R5 a history tool-use name longer than 64 characters goes as kiroToolName(name) on the direct
//      path and in full on the old one. (Kept for older trees: since 1.1.5 both paths shorten it in
//      the shared turn builder, so it no longer applies.)
//   R6 on a connection that asks for the OpenAI-format cache_control passthrough, the direct
//      payload equals the old path's payload for the same body without that setting.
//   R7 a text block of a message whose `text` is not a string (the Messages API refuses it) reads
//      as empty text on the direct path, so it is compared with the old path given "" there (the
//      old path read a nested array of blocks as content and wrote other values with String()).
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";

const write = (line: string) => process.stdout.write(`${line}\n`);
// The code under test logs while it works (database set-up, translator notes), some of it while
// its modules load, so the console is quieted before they are imported below.
for (const level of ["log", "info", "debug", "warn"] as const) console[level] = () => {};

const { initTranslators, translateRequest } = await import("../../open-sse/translator/index.ts");
const { getRequestTranslator, register } = await import("../../open-sse/translator/registry.ts");
const { adjustMaxTokens } = await import("../../open-sse/translator/helpers/maxTokensHelper.ts");
const { claudeReasoningEffort } =
  await import("../../open-sse/translator/helpers/claudeRequestParts.ts");
const { resolveKiroModelAlias } =
  await import("../../open-sse/translator/request/openai-to-kiro/adaptiveThinking.ts");
const { KIRO_UNSUPPORTED_CONTEXT_1M_MESSAGE } =
  await import("../../open-sse/translator/request/openai-to-kiro/kiroPayload.ts");
const { kiroToolName, sanitizeKiroTools } = await import("../../open-sse/utils/kiroSanitizer.ts");
const { INTERRUPTED_TOOL_RESULT } =
  await import("../../open-sse/translator/helpers/toolResultOrder.ts");
const { KiroExecutor, kiroHelperPromptKey } = await import("../../open-sse/executors/kiro.ts");

type Json = Record<string, any>;
type Rule = "R1" | "R2" | "R3" | "R4" | "R5" | "R6" | "R7";
const RULES: Rule[] = ["R1", "R2", "R3", "R4", "R5", "R6", "R7"];

let failed = 0;
const check = (name: string, ok: boolean, detail = "") => {
  if (!ok) failed++;
  write(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`);
};

// ---- a frozen clock ----------------------------------------------------------------------------
// The current message starts with `[Context: Current date is <today> (UTC)]`; both payloads of a pair must
// carry the same line, so translations run with a Date whose "now" never moves. It is put in place
// only for the length of one translation.
const RealDate = Date;
const FROZEN_MS = RealDate.UTC(2031, 4, 6, 7, 8, 9, 123);
const FROZEN_ISO = new RealDate(FROZEN_MS).toISOString();
class FrozenDate extends RealDate {
  constructor(...args: unknown[]) {
    if (args.length === 0) super(FROZEN_MS);
    else super(...(args as [number]));
  }
  static now(): number {
    return FROZEN_MS;
  }
}

// ---- what the two translators receive ---------------------------------------------------------
// translateRequest cleans the body before either translator sees it (missing tool results added,
// orphan results removed, thinking dropped after a prefill, ...). The rules are decided on that
// body, so the two translators are wrapped to keep a copy of their input; the wrappers call the
// real translators unchanged.
await initTranslators();
const realClaudeToKiro = getRequestTranslator("claude", "kiro");
const realClaudeToOpenAI = getRequestTranslator("claude", "openai");
let received: unknown;
register("claude", "kiro", (model, body, stream, credentials) => {
  received = structuredClone(body);
  return realClaudeToKiro(model, body, stream, credentials);
});
register("claude", "openai", (model, body, stream, credentials) => {
  received = structuredClone(body);
  return realClaudeToOpenAI(model, body, stream, credentials);
});

const SWITCH = "TROUTEAI_KIRO_CLAUDE_DIRECT";
const savedSwitch = process.env[SWITCH];
const KIRO_ENV = ["TROUTEAI_KIRO_SEND_THINKING", "TROUTEAI_KIRO_SPLIT_SYSTEM"];
const savedKiroEnv = KIRO_ENV.map((name) => process.env[name]);

type Call = {
  stream: boolean;
  credentials: Json | null;
  /** translateRequest's options (preCompressionBody, preserveCacheControl, ...). */
  options?: Json;
  /** The OpenAI-format cache_control passthrough (R6): on the connection, or the internal flag. */
  cacheSetting?: "connection" | "flag";
  /** Kiro switches read by the shared builder, set for both paths. */
  env?: Record<string, string>;
};
type Outcome = { payload: Json | null; error: string; received: Json | undefined };

const PROFILE_ARN = "arn:aws:codewhisperer:us-east-1:000000000000:profile/TEST";
const CREDS = { providerSpecificData: { profileArn: PROFILE_ARN } };
const CALL: Call = { stream: true, credentials: CREDS };

/** The call with the cache_control passthrough setting turned on, as a connection would ask. */
function withCacheSetting(call: Call): Call {
  const credentials = call.credentials || {};
  if (call.cacheSetting === "flag") {
    return { ...call, credentials: { ...credentials, _preserveCacheControl: true } };
  }
  return {
    ...call,
    credentials: {
      ...credentials,
      providerSpecificData: {
        ...(credentials.providerSpecificData || {}),
        cache: { cacheControlPassthrough: "openai-format", supportsPromptCaching: true },
      },
    },
    options: { ...(call.options || {}), preserveCacheControl: true },
  };
}

// Direct runs alternate between an unset switch and "1": both mean the direct path.
let directRuns = 0;
function translate(direct: boolean, model: string, body: unknown, call: Call): Outcome {
  if (!direct) process.env[SWITCH] = "0";
  else if (directRuns++ % 2 === 0) delete process.env[SWITCH];
  else process.env[SWITCH] = "1";
  const env = call.env || {};
  for (const name of KIRO_ENV) {
    if (name in env) process.env[name] = env[name];
    else delete process.env[name];
  }
  received = undefined;
  globalThis.Date = FrozenDate as DateConstructor;
  try {
    const payload = translateRequest(
      "claude",
      "kiro",
      model,
      structuredClone(body),
      call.stream,
      call.credentials ? structuredClone(call.credentials) : call.credentials,
      "kiro",
      null,
      call.options ? structuredClone(call.options) : undefined
    );
    // What goes on the wire: JSON (undefined values and hidden markers dropped).
    return { payload: JSON.parse(JSON.stringify(payload)), error: "", received: received as Json };
  } catch (e) {
    return {
      payload: null,
      error: e instanceof Error ? e.message || e.name : String(e),
      received: received as Json,
    };
  } finally {
    globalThis.Date = RealDate;
  }
}

// ---- comparing two payloads -------------------------------------------------------------------
const show = (value: unknown, max = 160) => {
  const s = value === undefined ? "(absent)" : JSON.stringify(value);
  return s.length > max ? `${s.slice(0, max)}...` : s;
};

/** The JSON path of the first difference between `a` and `b` (key order included), or null. */
function firstDifference(a: unknown, b: unknown, path = "$"): string | null {
  if (Object.is(a, b)) return null;
  const bothObjects = a && b && typeof a === "object" && typeof b === "object";
  if (!bothObjects || Array.isArray(a) !== Array.isArray(b)) {
    return `${path}: direct ${show(a)} | old ${show(b)}`;
  }
  if (Array.isArray(a) && Array.isArray(b)) {
    for (let i = 0; i < Math.max(a.length, b.length); i++) {
      const d = firstDifference(a[i], b[i], `${path}[${i}]`);
      if (d) return d;
    }
    return null;
  }
  const ka = Object.keys(a as Json);
  const kb = Object.keys(b as Json);
  for (const key of new Set([...ka, ...kb])) {
    const d = firstDifference((a as Json)[key], (b as Json)[key], `${path}.${key}`);
    if (d) return d;
  }
  return ka.join() === kb.join()
    ? null
    : `${path}: key order, direct ${ka.join(",")} | old ${kb.join(",")}`;
}

const current = (p: Json) => p.conversationState.currentMessage.userInputMessage;
const history = (p: Json): Json[] => p.conversationState.history;

/** Every toolResults list of a payload with its place (history index, or -1 for the current). */
function toolResultLists(p: Json): Array<[number, Json[]]> {
  const lists: Array<[number, Json[]]> = [];
  history(p).forEach((h, i) => {
    const list = h?.userInputMessage?.userInputMessageContext?.toolResults;
    if (Array.isArray(list)) lists.push([i, list]);
  });
  const list = current(p)?.userInputMessageContext?.toolResults;
  if (Array.isArray(list)) lists.push([-1, list]);
  return lists;
}

const historyToolUses = (p: Json): Json[] =>
  history(p).flatMap((h) => h?.assistantResponseMessage?.toolUses || []);

/** Ids whose first tool_result block (the one the translators keep) has is_error. */
function errorResultIds(body: Json | undefined): Set<string> {
  const first = new Map<string, boolean>();
  for (const msg of Array.isArray(body?.messages) ? body.messages : []) {
    if (!Array.isArray(msg?.content)) continue;
    for (const block of msg.content) {
      if (block?.type !== "tool_result") continue;
      const id = String(block.tool_use_id ?? "");
      if (id && !first.has(id)) first.set(id, Boolean(block.is_error));
    }
  }
  return new Set([...first].filter(([, isError]) => isError).map(([id]) => id));
}

/** Every tool id that has at least one tool_result with is_error true. */
function anyErrorResultIds(body: Json | undefined): Set<string> {
  const ids = new Set<string>();
  for (const msg of Array.isArray(body?.messages) ? body.messages : []) {
    if (!Array.isArray(msg?.content)) continue;
    for (const block of msg.content) {
      if (block?.type === "tool_result" && block.is_error && block.tool_use_id != null) {
        ids.add(String(block.tool_use_id));
      }
    }
  }
  return ids;
}

/** The model id names an effort (-low ... -max): then R4 never applies. */
function suffixEffort(model: string): string {
  try {
    return resolveKiroModelAlias(model).effort;
  } catch {
    return "";
  }
}

function adaptiveWithoutEffort(body: Json | undefined): boolean {
  return body?.thinking?.type === "adaptive" && claudeReasoningEffort(body, true) === undefined;
}

/** A text block of a message whose `text` is not a string (R7). */
const isOddTextBlock = (block: unknown) =>
  !!block &&
  typeof block === "object" &&
  (block as Json).type === "text" &&
  typeof (block as Json).text !== "string";

function hasOddText(body: Json | undefined): boolean {
  const messages = Array.isArray(body?.messages) ? body.messages : [];
  return messages.some((m: Json) => Array.isArray(m?.content) && m.content.some(isOddTextBlock));
}

/** `body` with "" as the text of every text block of a message whose text is not a string. */
function withOddTextEmpty(body: Json): Json {
  if (!Array.isArray(body.messages)) return body;
  return {
    ...body,
    messages: body.messages.map((m: Json) =>
      Array.isArray(m?.content)
        ? {
            ...m,
            content: m.content.map((b: Json) => (isOddTextBlock(b) ? { ...b, text: "" } : b)),
          }
        : m
    ),
  };
}

function withEffortHigh(body: Json): Json {
  const config = body.output_config;
  const base = config && typeof config === "object" && !Array.isArray(config) ? config : {};
  return { ...body, output_config: { ...base, effort: "high" } };
}

/** A payload pair to compare: the body the translators got, and the rules R4 / R6 decided. */
type Pair = { seen: Json | undefined; direct: Json; ref: Json; rules: Rule[] };
type Comparison = { ok: boolean; detail: string; used: Rule[] };
type Result = Comparison & { error: string; direct: Outcome; old: Outcome; pair: Pair | null };

const stats = {
  compared: 0,
  sameError: 0,
  rules: Object.fromEntries(RULES.map((r) => [r, 0])) as Record<Rule, number>,
};

/**
 * Translate `body` on both paths and compare the payloads after the rules (comparePayloads). R4
 * and R6 pick the old payload to compare with: the old path given effort "high", or run without
 * the cache_control setting.
 */
function differential(model: string, body: Json, call: Call = CALL): Result {
  const directCall = call.cacheSetting ? withCacheSetting(call) : call;
  const direct = translate(true, model, body, directCall);
  const old = translate(false, model, body, directCall);
  const result = (ok: boolean, detail: string, used: Rule[] = [], pair: Pair | null = null) => ({
    ok,
    detail,
    used,
    error: direct.error || old.error,
    direct,
    old,
    pair,
  });

  if (direct.error || old.error) {
    if (direct.error === old.error) {
      stats.sameError++;
      return result(true, `both: ${show(direct.error, 120)}`);
    }
    return result(false, `direct error ${show(direct.error)} | old error ${show(old.error)}`);
  }
  if (JSON.stringify(direct.received) !== JSON.stringify(old.received)) {
    return result(
      false,
      `the two translators got different bodies: ${firstDifference(direct.received, old.received)}`
    );
  }

  const rules: Rule[] = [];
  const seen = direct.received;
  // R6: the reference is the old path without the setting.
  const refCall = call.cacheSetting ? { ...call, cacheSetting: undefined } : call;
  let ref = old;
  if (call.cacheSetting) {
    ref = translate(false, model, body, refCall);
    if (ref.error) return result(false, `old path without the setting threw ${show(ref.error)}`);
    if (JSON.stringify(ref.payload) !== JSON.stringify(old.payload)) rules.push("R6");
  }
  // R4: adaptive thinking that names no effort, on a model id without an effort suffix.
  let refBody = body;
  if (adaptiveWithoutEffort(seen) && suffixEffort(model) === "") {
    refBody = withEffortHigh(refBody);
    const high = translate(false, model, refBody, refCall);
    if (high.error) return result(false, `old path with effort high threw ${show(high.error)}`);
    if (JSON.stringify(high.payload) !== JSON.stringify(ref.payload)) rules.push("R4");
    ref = high;
  }
  // R7: text that is not a string reads as empty on the direct path.
  if (hasOddText(seen)) {
    const blank = translate(false, model, withOddTextEmpty(refBody), refCall);
    if (blank.error) return result(false, `old path with empty text threw ${show(blank.error)}`);
    if (JSON.stringify(blank.payload) !== JSON.stringify(ref.payload)) rules.push("R7");
    ref = blank;
  }

  const pair: Pair = { seen, direct: direct.payload as Json, ref: ref.payload as Json, rules };
  const cmp = comparePayloads(pair);
  stats.compared++;
  for (const rule of cmp.used) stats.rules[rule]++;
  return result(cmp.ok, cmp.detail, cmp.used, pair);
}

/**
 * Compare the direct payload with the old one after the rules R1, R2, R3 and R5 (R4 and R6 are
 * in `pair.rules` already). Also asserts what the rules promise in the other direction: the
 * direct payload carries `_answerFormat`, keeps the client's max_tokens, sends every kept
 * is_error result as "error", and has no history tool name over 64 characters.
 */
function comparePayloads(pair: Pair): Comparison {
  const { seen } = pair;
  const rules = new Set<Rule>(pair.rules);
  const fail = (detail: string): Comparison => ({ ok: false, detail, used: [] });
  const d = structuredClone(pair.direct);
  const r = structuredClone(pair.ref);

  // R1
  if (d._answerFormat !== "claude") {
    return fail(`the direct payload has no _answerFormat "claude" (${show(d._answerFormat)})`);
  }
  if ("_answerFormat" in r)
    return fail(`the old payload has _answerFormat ${show(r._answerFormat)}`);
  delete d._answerFormat;
  rules.add("R1");

  // R2, and the direct path really keeps the client's own limit.
  const asked = seen?.max_tokens ? Math.max(1, Number(seen.max_tokens)) : NaN;
  const wantDirect = asked > 0 ? Math.floor(asked) : undefined;
  const adjusted = seen?.max_tokens ? Number(adjustMaxTokens(seen)) : NaN;
  const wantOld = adjusted > 0 ? Math.floor(adjusted) : undefined;
  if (d._clientLimits?.maxTokens !== wantDirect) {
    return fail(
      `direct _clientLimits.maxTokens ${show(d._clientLimits?.maxTokens)}, want ${show(wantDirect)}`
    );
  }
  // Only where the direct payload carries the client's own limit and the old one the raised one.
  if (
    wantDirect !== undefined &&
    wantDirect !== wantOld &&
    d._clientLimits?.maxTokens === wantDirect &&
    r._clientLimits?.maxTokens === wantOld
  ) {
    for (const p of [d, r]) {
      if (!p._clientLimits) continue;
      delete p._clientLimits.maxTokens;
      if (Object.keys(p._clientLimits).length === 0) delete p._clientLimits;
    }
    rules.add("R2");
  }

  // R3, both directions. The first Kiro result with an id is the one the translators kept (a
  // later one with that id is a placeholder for another call that reused the id), so only that
  // result, or a copy of it, may say "error".
  const errorIds = errorResultIds(seen);
  // A call the client sent no result for gets a failed result that says it was interrupted:
  // status "error" on the direct path, the same words with "success" on the old one.
  const interrupted = (entry: Json) => entry?.content?.[0]?.text === INTERRUPTED_TOOL_RESULT;
  for (const [, list] of toolResultLists(d)) {
    const wrong = list.find((entry) => interrupted(entry) && entry.status !== "error");
    if (wrong)
      return fail(`the interrupted call ${wrong.toolUseId} reaches Kiro as ${show(wrong.status)}`);
  }
  const keptContent = new Map<string, string>();
  for (const [, list] of toolResultLists(d)) {
    for (const entry of list) {
      const id = String(entry?.toolUseId);
      if (!keptContent.has(id)) keptContent.set(id, JSON.stringify(entry?.content));
      if (keptContent.get(id) === JSON.stringify(entry?.content) && errorIds.has(id)) {
        if (entry.status !== "error") {
          return fail(`the is_error result ${id} reaches Kiro as ${show(entry.status)}`);
        }
      }
    }
  }
  // A reused id: each result is paired with the call of its own turn, so a later turn's failed
  // result with that id may be the one that says "error" (the old path says "success").
  const anyErrorIds = anyErrorResultIds(seen);
  const refLists = new Map(toolResultLists(r));
  for (const [at, list] of toolResultLists(d)) {
    const other = refLists.get(at);
    if (!other || other.length !== list.length) continue;
    list.forEach((entry, j) => {
      const id = String(entry?.toolUseId);
      if (
        interrupted(entry) &&
        entry.status === "error" &&
        other[j]?.status === "success" &&
        entry.toolUseId === other[j].toolUseId &&
        interrupted(other[j])
      ) {
        entry.status = "success";
        rules.add("R3");
        return;
      }
      if (
        entry?.status === "error" &&
        other[j]?.status === "success" &&
        entry.toolUseId === other[j].toolUseId &&
        (anyErrorIds.has(id) ||
          (errorIds.has(id) && keptContent.get(id) === JSON.stringify(entry.content)))
      ) {
        entry.status = "success";
        rules.add("R3");
      }
    });
  }

  // R3 for a result that goes as text (it answers no tool use of the turn before it): on the
  // direct path a failed one says so on the line after its "[Tool Result ...]" header, on the old
  // path it is a success and has no such line. Only a user turn whose text is the old one with
  // those lines added. The conversation id is a hash of the first question's text, which may be
  // such a turn: when the payloads are equal apart from it, the id may differ too.
  const MARKER_LINE = /(\[Tool Result(?: \([^)\n]*\))?\]\n)\[tool_error: true\]\n/g;
  const userTurns = (p: Json): Json[] => [...history(p).map((h) => h?.userInputMessage), current(p)];
  const refTurns = userTurns(r);
  let markerLines = false;
  userTurns(d).forEach((turn, i) => {
    const other = refTurns[i];
    if (typeof turn?.content !== "string" || typeof other?.content !== "string") return;
    if (turn.content === other.content) return;
    const unmarked = turn.content.replace(MARKER_LINE, "$1");
    if (unmarked === turn.content || unmarked !== other.content) return;
    turn.content = unmarked;
    markerLines = true;
    rules.add("R3");
  });
  if (markerLines && d.conversationState && r.conversationState) {
    const withoutId = (p: Json) => JSON.stringify({ ...p, conversationState: { ...p.conversationState, conversationId: "" } });
    if (withoutId(d) === withoutId(r)) d.conversationState.conversationId = r.conversationState.conversationId;
  }

  // R5, and no history name over Kiro's limit on the direct path.
  const longName = historyToolUses(d).find(
    (u) => typeof u?.name === "string" && u.name.length > 64
  );
  if (longName) return fail(`history tool name over 64 characters: ${show(longName.name)}`);
  history(d).forEach((h, i) => {
    const uses = h?.assistantResponseMessage?.toolUses;
    const refUses = history(r)[i]?.assistantResponseMessage?.toolUses;
    if (!Array.isArray(uses) || !Array.isArray(refUses) || uses.length !== refUses.length) return;
    uses.forEach((entry, j) => {
      const full = refUses[j]?.name;
      if (typeof full === "string" && full.length > 64 && entry?.name === kiroToolName(full)) {
        entry.name = full;
        rules.add("R5");
      }
    });
  });

  const used = RULES.filter((rule) => rules.has(rule));
  if (JSON.stringify(d) === JSON.stringify(r))
    return { ok: true, detail: `rules ${used.join(" ")}`, used };
  return { ok: false, detail: describeDifference(d, r), used };
}

/**
 * The first difference, with the conversation id looked at last: it is a hash of the first user
 * text, so a different text would otherwise be reported as a different id.
 */
function describeDifference(d: Json, r: Json): string {
  const withoutId = (p: Json) => {
    const copy = structuredClone(p);
    if (copy.conversationState) delete copy.conversationState.conversationId;
    return copy;
  };
  const first = firstDifference(withoutId(d), withoutId(r));
  const ids = d.conversationState?.conversationId !== r.conversationState?.conversationId;
  if (first) return ids ? `${first}; the conversationId differs too` : first;
  return firstDifference(d, r) || "the JSON differs";
}

/** One fixture: the differential under a name that says which Claude Code item it covers. */
function fixture(item: string, model: string, body: Json, call: Call = CALL): Result {
  const res = differential(model, body, call);
  check(`${item}: same payload as the old path`, res.ok && !res.error, res.detail);
  return res;
}

function sameError(item: string, model: string, body: Json, want?: string, call = CALL): Result {
  const res = differential(model, body, call);
  check(
    `${item}: the same error on both paths`,
    res.ok && res.error !== "" && (want === undefined || res.error === want),
    res.detail
  );
  return res;
}

// ---- fake content -----------------------------------------------------------------------------
const PNG =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGA" +
  "WjR9awAAAABJRU5ErkJggg==";
const JPEG = "/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAgGBgcGBQgHBwcJCQgKDBQNDAsLDBkSEw8UHRofHh0aHBwg";
const png = (data = PNG) => ({
  type: "image",
  source: { type: "base64", media_type: "image/png", data },
});
const jpeg = () => ({
  type: "image",
  source: { type: "base64", media_type: "image/jpeg", data: JPEG },
});

// A one-page PDF with a text object, so the PDF reader has real text to find.
const PDF_TEXT = "Invoice total 4242";
const TINY_PDF = (() => {
  const stream = `BT /F1 18 Tf 20 70 Td (${PDF_TEXT}) Tj ET`;
  const objs = [
    "<< /Type /Catalog /Pages 2 0 R >>",
    "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 300 144] /Contents 4 0 R " +
      "/Resources << /Font << /F1 5 0 R >> >> >>",
    `<< /Length ${stream.length} >>\nstream\n${stream}\nendstream`,
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
  ];
  let out = "%PDF-1.4\n";
  objs.forEach((o, i) => {
    out += `${i + 1} 0 obj\n${o}\nendobj\n`;
  });
  out += "trailer\n<< /Size 6 /Root 1 0 R >>\n%%EOF\n";
  return Buffer.from(out).toString("base64");
})();
const pdfDoc = (title = "invoice.pdf") => ({
  type: "document",
  title,
  source: { type: "base64", media_type: "application/pdf", data: TINY_PDF },
});

const BILLING = "x-anthropic-billing-header: cc_version=9.9.9.abc; cc_entrypoint=cli; cch=0f0f0;";
const LONG_MCP_1 =
  "mcp__plugin_github_enterprise_server__search_repositories_by_topic_and_language";
const LONG_MCP_2 = "mcp__browser_automation_extension__read_page_accessibility_tree_with_filters";
const objectSchema = (properties: Json = {}, required: string[] = []) => ({
  type: "object",
  properties,
  ...(required.length ? { required } : {}),
});
const tool = (name: string, description = `${name} tool`, schema: Json = objectSchema()) => ({
  name,
  description,
  input_schema: schema,
});
const BASH = tool(
  "Bash",
  "Run a shell command.",
  objectSchema({ command: { type: "string" } }, ["command"])
);
const READ = tool("Read", "Read a file.", objectSchema({ file_path: { type: "string" } }));
const WEB_SEARCH = {
  type: "web_search_20250305",
  name: "web_search",
  max_uses: 5,
  allowed_domains: ["example.org"],
};
const WEB_FETCH = { type: "web_fetch_20250910", name: "web_fetch", max_uses: 2 };
const user = (content: unknown) => ({ role: "user", content });
const assistant = (content: unknown) => ({ role: "assistant", content });
const text = (t: string, extra: Json = {}) => ({ type: "text", text: t, ...extra });
const toolUse = (id: string, name: string, input: unknown = {}) => ({
  type: "tool_use",
  id,
  name,
  input,
});
const result = (id: string, content: unknown, extra: Json = {}) => ({
  type: "tool_result",
  tool_use_id: id,
  content,
  ...extra,
});
const wrap = (t: string) => `<system-reminder>\n${t}\n</system-reminder>`;
const base = (model: string, messages: unknown[], extra: Json = {}): Json => ({
  model,
  max_tokens: 4096,
  messages,
  ...extra,
});
const effortOf = (p: Json | null) => p?.additionalModelRequestFields?.output_config?.effort ?? null;
const timeLine = `[Context: Current date is ${FROZEN_ISO.slice(0, 10)} (UTC)]`;
/** The current message without the per-request lines in front (thinking directive, time). */
const question = (p: Json) =>
  String(current(p).content)
    .replace(/^<thinking_mode>[^\n]*\n\n/, "")
    .replace(`${timeLine}\n\n`, "");

// ---- 1. explicit fixtures, one or more per Claude Code item -----------------------------------
const S5 = "claude-sonnet-5";
{
  const res = fixture(
    "system prompt as a string",
    S5,
    base(S5, [user("hello")], { system: "You are a careful assistant." })
  );
  const p = res.direct.payload;
  check(
    "system prompt as a string: its own first turn in <system-reminder> tags, then (empty)",
    !!p &&
      history(p)[0]?.userInputMessage?.content === wrap("You are a careful assistant.") &&
      history(p)[1]?.assistantResponseMessage?.content === "(empty)" &&
      question(p) === "hello",
    p ? show(history(p).slice(0, 2)) : ""
  );
  check(
    "the clock is frozen: the date line names the fixed day",
    !!p && String(current(p).content).startsWith(timeLine),
    p ? show(current(p).content, 80) : ""
  );
}
{
  const system = [
    text(BILLING),
    text("You are a coding agent.", { cache_control: { type: "ephemeral" } }),
    text("Follow the repository rules.", { cache_control: { type: "ephemeral", ttl: "1h" } }),
  ];
  const res = fixture(
    "system prompt as text blocks with cache_control and the billing header",
    S5,
    base(S5, [user([text("hi", { cache_control: { type: "ephemeral" } })])], { system })
  );
  const p = res.direct.payload;
  const json = JSON.stringify(p);
  check(
    "system blocks: joined by a newline, the billing line and every cache_control left out",
    !!p &&
      history(p)[0]?.userInputMessage?.content ===
        wrap("You are a coding agent.\nFollow the repository rules.") &&
      !json.includes("x-anthropic-billing-header") &&
      !json.includes("cache_control") &&
      !json.includes("ephemeral"),
    p ? show(history(p)[0]) : ""
  );
}
{
  const res = fixture(
    "text content as a string and as blocks",
    S5,
    base(S5, [
      user("first question"),
      assistant("first answer"),
      user([text("line one"), text("line two")]),
    ])
  );
  const p = res.direct.payload;
  check(
    "text blocks: joined by a newline in the current message, history in order",
    !!p &&
      question(p) === "line one\nline two" &&
      // The earlier turn as it was sent: the date line before its text (no thinking on this model).
      history(p)[0]?.userInputMessage?.content === `${timeLine}\n\nfirst question` &&
      history(p)[1]?.assistantResponseMessage?.content === "first answer",
    p ? show(current(p).content) : ""
  );
}
{
  const res = fixture(
    "images: base64 PNG, base64 JPEG and a data URL source",
    S5,
    base(S5, [
      user([
        png(),
        jpeg(),
        { type: "image", source: { type: "url", url: `data:image/webp;base64,${PNG}` } },
        text("what is in these?"),
      ]),
    ])
  );
  const p = res.direct.payload;
  check(
    "images: Kiro gets each as {format, source.bytes} on the current message, in order",
    !!p &&
      JSON.stringify(current(p).images) ===
        JSON.stringify([
          { format: "png", source: { bytes: PNG } },
          { format: "jpeg", source: { bytes: JPEG } },
          { format: "webp", source: { bytes: PNG } },
        ]),
    p ? show(current(p).images) : ""
  );
  sameError(
    "image given by an http URL (not fetched before translation)",
    S5,
    base(S5, [user([{ type: "image", source: { type: "url", url: "https://example.org/a.png" } }])])
  );
  sameError(
    "image given by a Files API id",
    S5,
    base(S5, [user([{ type: "image", source: { type: "file", file_id: "file_011" } }])])
  );
  sameError(
    "image sent to a Kiro model that cannot see",
    "deepseek-3.2",
    base("deepseek-3.2", [user([png(), text("describe")])])
  );
}
{
  const res = fixture(
    "PDF document as base64",
    S5,
    base(S5, [user([pdfDoc(), text("what is the total?")])])
  );
  const p = res.direct.payload;
  const json = JSON.stringify(p);
  check(
    "PDF document: its text reaches Kiro in a <document> block, no base64",
    !!p &&
      question(p).includes(PDF_TEXT) &&
      question(p).includes("<document_content>") &&
      question(p).includes("invoice.pdf (PDF, 1 page)") &&
      !json.includes(TINY_PDF.slice(0, 40)),
    p ? show(question(p), 120) : ""
  );
  const res2 = fixture(
    "text document source and a PDF that has no text",
    S5,
    base(S5, [
      user([
        {
          type: "document",
          title: "notes.txt",
          source: { type: "text", media_type: "text/plain", data: "Meeting at noon." },
          citations: { enabled: true },
        },
        {
          type: "document",
          title: "scan.pdf",
          source: {
            type: "base64",
            media_type: "application/pdf",
            data: "JVBERi0xLjQK".repeat(30),
          },
        },
        text("summarize"),
      ]),
    ])
  );
  const q = res2.direct.payload;
  check(
    "documents: the text document as text, the unreadable PDF as a note",
    !!q &&
      question(q).includes("Meeting at noon.") &&
      question(q).includes("notes.txt (text document)") &&
      question(q).includes("no readable text"),
    q ? show(question(q), 120) : ""
  );
}
{
  const res = fixture(
    "tool_use, and a tool_result as a string",
    S5,
    base(
      S5,
      [
        user("list the files"),
        assistant([text("Listing."), toolUse("toolu_01", "Bash", { command: "ls" })]),
        user([result("toolu_01", "a.txt\nb.txt")]),
      ],
      { tools: [BASH] }
    )
  );
  const p = res.direct.payload;
  const turn = p && history(p).at(-1)?.assistantResponseMessage;
  check(
    "tool_use: the assistant turn carries {toolUseId, name, input}",
    !!turn &&
      turn.content === "Listing." &&
      JSON.stringify(turn.toolUses) ===
        JSON.stringify([{ toolUseId: "toolu_01", name: "Bash", input: { command: "ls" } }]),
    turn ? show(turn) : ""
  );
  check(
    "tool_result as a string: the current message carries it, the tool list rides along",
    !!p &&
      JSON.stringify(current(p).userInputMessageContext?.toolResults) ===
        JSON.stringify([
          { toolUseId: "toolu_01", status: "success", content: [{ text: "a.txt\nb.txt" }] },
        ]) &&
      current(p).userInputMessageContext?.tools?.[0]?.toolSpecification?.name === "Bash",
    p ? show(current(p).userInputMessageContext) : ""
  );
}
{
  const res = fixture(
    "tool_result as text blocks",
    S5,
    base(
      S5,
      [
        user("read it"),
        assistant([toolUse("toolu_02", "Read", { file_path: "/a.txt" })]),
        user([result("toolu_02", [text("line 1"), text("line 2")]), text("go on")]),
      ],
      { tools: [READ] }
    )
  );
  const p = res.direct.payload;
  check(
    "tool_result blocks: their text joined by a newline, the user's text beside them",
    !!p &&
      current(p).userInputMessageContext?.toolResults?.[0]?.content?.[0]?.text ===
        "line 1\nline 2" &&
      question(p) === "go on",
    p ? show(current(p).userInputMessageContext?.toolResults) : ""
  );
}
{
  const res = fixture(
    "tool_result with an image block inside (a Read of a picture)",
    S5,
    base(
      S5,
      [
        user("open the picture"),
        assistant([toolUse("toolu_03", "Read", { file_path: "/shot.png" })]),
        user([result("toolu_03", [png()])]),
      ],
      { tools: [READ] }
    )
  );
  const p = res.direct.payload;
  check(
    "tool_result image: the picture rides on the user turn, the result says so in text",
    !!p &&
      current(p).images?.[0]?.format === "png" &&
      current(p).userInputMessageContext?.toolResults?.[0]?.content?.[0]?.text ===
        "[tool returned an image; see attached]",
    p ? show(current(p).userInputMessageContext?.toolResults) : ""
  );
}
{
  const res = fixture(
    "tool_result with is_error",
    S5,
    base(
      S5,
      [
        user("run the tests"),
        assistant([
          toolUse("toolu_04", "Bash", { command: "npm test" }),
          toolUse("toolu_05", "Bash"),
        ]),
        user([
          result("toolu_04", "Exit code 1\n1 failing", { is_error: true }),
          result("toolu_05", "ok"),
        ]),
      ],
      { tools: [BASH] }
    )
  );
  const p = res.direct.payload;
  const statuses = p
    ? (current(p).userInputMessageContext?.toolResults || []).map((r: Json) => r.status).join(",")
    : "";
  // Both paths send the failed result as "error" now, so no rule has to excuse a difference.
  check(
    "tool_result with is_error: status error on Kiro, the other result success, on both paths",
    statuses === "error,success" && res.ok && !res.used.includes("R3"),
    `${statuses}; ${res.detail}`
  );
}
{
  const res = fixture(
    "thinking block with a signature",
    S5,
    base(S5, [
      user("question"),
      assistant([
        { type: "thinking", thinking: "Let me think.", signature: "c2lnLTE=" },
        text("Answer."),
      ]),
      user("more"),
    ])
  );
  const p = res.direct.payload;
  check(
    "signed thinking: back to Kiro as reasoningContent.reasoningText with its signature",
    !!p &&
      JSON.stringify(history(p).at(-1)?.assistantResponseMessage) ===
        JSON.stringify({
          content: "Answer.",
          reasoningContent: { reasoningText: { text: "Let me think.", signature: "c2lnLTE=" } },
        }),
    p ? show(history(p).at(-1)) : ""
  );
  const res2 = fixture(
    "redacted_thinking block",
    S5,
    base(S5, [
      user("question"),
      assistant([{ type: "redacted_thinking", data: "ZW5jcnlwdGVk" }, text("Done.")]),
      user("thanks"),
    ])
  );
  const q = res2.direct.payload;
  check(
    "redacted_thinking: back to Kiro as reasoningContent.redactedContent",
    !!q &&
      history(q).at(-1)?.assistantResponseMessage?.reasoningContent?.redactedContent ===
        "ZW5jcnlwdGVk",
    q ? show(history(q).at(-1)) : ""
  );
  const res3 = fixture(
    "thinking without a signature, and a thinking-only assistant turn",
    S5,
    base(S5, [
      user("q1"),
      assistant([{ type: "thinking", thinking: "unsigned" }, text("a1")]),
      user("q2"),
      assistant([{ type: "thinking", thinking: "only thinking", signature: "c2lnLTI=" }]),
      user("q3"),
    ])
  );
  const t = res3.direct.payload;
  check(
    "unsigned thinking is not sent; a thinking-only turn is (empty) with its reasoning",
    !!t &&
      !history(t)[1]?.assistantResponseMessage?.reasoningContent &&
      history(t)[3]?.assistantResponseMessage?.content === "(empty)" &&
      history(t)[3]?.assistantResponseMessage?.reasoningContent?.reasoningText?.signature ===
        "c2lnLTI=",
    t ? show(history(t)) : ""
  );
}
{
  const mcpTools = [
    tool(LONG_MCP_1, "Search repositories.", objectSchema({ topic: { type: "string" } })),
    tool(LONG_MCP_2, "Read the page."),
    BASH,
  ];
  const messages = [
    user("find repositories about parsers"),
    assistant([
      toolUse("toolu_06", LONG_MCP_1, { topic: "parsers" }),
      toolUse("toolu_07", LONG_MCP_2),
    ]),
    user([result("toolu_06", "3 repositories"), result("toolu_07", "page text")]),
    assistant([text("Found 3.")]),
    user("next"),
  ];
  const res = fixture(
    "MCP tools with names over 64 characters, used in history",
    S5,
    base(S5, messages, { tools: mcpTools })
  );
  const p = res.direct.payload;
  const names = p ? historyToolUses(p).map((u) => u.name) : [];
  const specs = p
    ? sanitizeKiroTools(current(p).userInputMessageContext?.tools).tools.map(
        (t: Json) => t.toolSpecification.name
      )
    : [];
  check(
    // Both paths shorten them now (the shared turn builder), so R5 no longer applies.
    "long MCP names: history names are kiroToolName(name), as the sanitized tool list, on both paths",
    names.join() === [kiroToolName(LONG_MCP_1), kiroToolName(LONG_MCP_2)].join() &&
      names.every((n) => n.length <= 64 && specs.includes(n)) &&
      !res.used.includes("R5"),
    `${names.join(" ")}; ${res.detail}`
  );
  const res2 = fixture(
    "long MCP names in history without a tool list (Kiro gets tools made from the history)",
    S5,
    base(S5, messages)
  );
  const q = res2.direct.payload;
  const made = q
    ? sanitizeKiroTools(current(q).userInputMessageContext?.tools).tools.map(
        (t: Json) => t.toolSpecification.name
      )
    : [];
  check(
    "tools made from the history match the history names once sanitized",
    !!q && historyToolUses(q).every((u) => made.includes(u.name)) && made.length === 2,
    made.join(" ")
  );
}
{
  const plain = base(
    S5,
    [
      user("go"),
      assistant([toolUse("toolu_08", "Bash", { command: "pwd" })]),
      user([result("toolu_08", "/")]),
    ],
    { tools: [BASH, READ] }
  );
  const reference = differential(S5, plain).direct.payload;
  // Kiro has no tool-choice field: the choice reaches the model as one instruction after the
  // message (check-kiro-tool-choice.mts holds the words); auto adds nothing, nothing else differs.
  const choices: Array<[string, unknown, boolean]> = [
    ["auto", { type: "auto" }, false],
    ["any", { type: "any" }, true],
    ["tool", { type: "tool", name: "Bash" }, true],
    ["none", { type: "none" }, true],
    ["auto + disable_parallel_tool_use", { type: "auto", disable_parallel_tool_use: true }, true],
    ["any + disable_parallel_tool_use", { type: "any", disable_parallel_tool_use: true }, true],
  ];
  for (const [label, choice, worded] of choices) {
    const res = fixture(`tool_choice ${label}`, S5, { ...plain, tool_choice: choice });
    const payload = res.direct.payload ? structuredClone(res.direct.payload) : null;
    // A turn of tool results only has no time line; with an instruction it has words, and the
    // time line comes back with them (check-kiro-tool-turn.mts): compared without it.
    const noTime = (text: string) => text.replace(/\[Context: Current date is [^\]]*\]\n\n/, "");
    const content: string = payload ? noTime(current(payload).content) : "";
    const refContent: string = noTime(current(reference).content);
    const added = content.startsWith(refContent) ? content.slice(refContent.length) : "";
    if (payload) current(payload).content = refContent;
    const ref = structuredClone(reference);
    current(ref).content = refContent;
    check(
      `tool_choice ${label}: ${worded ? "one instruction after the message" : "nothing added"}, no Kiro field, nothing else differs`,
      !!payload &&
        (worded ? /^(\n\n)?[^\n]+$/.test(added) : content === refContent) &&
        JSON.stringify(payload) === JSON.stringify(ref),
      payload ? `${JSON.stringify(added)} ${firstDifference(payload, ref) || ""}` : res.error
    );
  }
}
{
  const res = fixture(
    "web search and web fetch server tools",
    S5,
    base(S5, [user("what is new in the guide?")], { tools: [WEB_SEARCH, WEB_FETCH, BASH] })
  );
  const p = res.direct.payload;
  const specNames = p
    ? (current(p).userInputMessageContext?.tools || []).map((t: Json) => t.toolSpecification.name)
    : [];
  check(
    "server tools: listed as Kiro tools named web_search and web_fetch, as on the old path",
    specNames.join() === "web_search,web_fetch,Bash",
    specNames.join()
  );
  const res2 = fixture(
    "earlier web search and web fetch blocks in the history",
    S5,
    base(
      S5,
      [
        user("search the guide"),
        assistant([
          {
            type: "server_tool_use",
            id: "srvtoolu_01",
            name: "web_search",
            input: { query: "guide 7.3" },
          },
          {
            type: "web_search_tool_result",
            tool_use_id: "srvtoolu_01",
            content: [
              {
                type: "web_search_result",
                title: "Guide",
                url: "https://example.org/guide",
                encrypted_content: "opaque",
              },
            ],
          },
          {
            type: "server_tool_use",
            id: "srvtoolu_02",
            name: "web_fetch",
            input: { url: "https://example.org/guide" },
          },
          {
            type: "web_fetch_tool_result",
            tool_use_id: "srvtoolu_02",
            content: {
              type: "web_fetch_result",
              url: "https://example.org/guide",
              content: {
                type: "document",
                source: {
                  type: "text",
                  media_type: "text/plain",
                  data: "The guide covers version 7.3.",
                },
              },
            },
          },
          text("It covers 7.3."),
        ]),
        user("and before?"),
      ],
      { tools: [WEB_SEARCH, WEB_FETCH] }
    )
  );
  const q = res2.direct.payload;
  const said = q ? String(history(q).at(-1)?.assistantResponseMessage?.content) : "";
  check(
    "earlier server tool blocks: query, result and fetched page reach Kiro as text",
    said.includes("[Searched the web for: guide 7.3]") &&
      /(^|\s)https:\/\/example\.org\/guide(\s|$)/.test(said) &&
      said.includes("The guide covers version 7.3.") &&
      said.includes("It covers 7.3."),
    show(said, 120)
  );
}
{
  const O55 = "claude-opus-5.5";
  for (const [budget, want] of [
    [1024, "low"],
    [8000, "medium"],
    [20000, "high"],
    [200000, "xhigh"],
  ] as const) {
    const res = fixture(
      `thinking enabled with budget_tokens ${budget}`,
      O55,
      base(O55, [user("think")], { thinking: { type: "enabled", budget_tokens: budget } })
    );
    check(
      `thinking budget ${budget}: Kiro gets effort ${want}`,
      effortOf(res.direct.payload) === want,
      `effort=${effortOf(res.direct.payload)}`
    );
  }
  for (const display of ["updates", "omitted", undefined]) {
    const thinking = { type: "adaptive", ...(display ? { display } : {}) };
    const label = `adaptive thinking (display ${display ?? "unset"}) with effort medium`;
    const res = fixture(
      label,
      S5,
      base(S5, [user("think")], { thinking, output_config: { effort: "medium" } })
    );
    check(
      `${label}: Kiro gets medium with display summarized`,
      effortOf(res.direct.payload) === "medium" &&
        res.direct.payload?.additionalModelRequestFields?.thinking?.display === "summarized" &&
        !res.used.includes("R4"),
      res.detail
    );
  }
  const res = fixture(
    "adaptive thinking without output_config.effort",
    S5,
    base(S5, [user("think")], { thinking: { type: "adaptive", display: "updates" } })
  );
  check(
    "adaptive thinking without an effort: high on the direct path, none on the old one (R4)",
    effortOf(res.direct.payload) === "high" &&
      effortOf(res.old.payload) === null &&
      res.used.includes("R4"),
    `direct ${effortOf(res.direct.payload)}, old ${effortOf(res.old.payload)}; ${res.detail}`
  );
  for (const [model, want] of [
    ["claude-opus-5.5-max", "max"],
    ["claude-sonnet-5-low", "low"],
    ["claude-opus-5.5-xhigh", "xhigh"],
  ] as const) {
    const r2 = fixture(
      `adaptive thinking without an effort on ${model}`,
      model,
      base(model, [user("think")], { thinking: { type: "adaptive" } })
    );
    check(
      `adaptive thinking without an effort on ${model}: the suffix wins on both paths (no R4)`,
      effortOf(r2.direct.payload) === want &&
        effortOf(r2.old.payload) === want &&
        !r2.used.includes("R4"),
      `direct ${effortOf(r2.direct.payload)}, old ${effortOf(r2.old.payload)}`
    );
  }
  const off = fixture(
    "thinking disabled",
    O55,
    base(O55, [user("quick")], { thinking: { type: "disabled" } })
  );
  check(
    "thinking disabled: Kiro gets the lowest effort with the thinking display omitted",
    JSON.stringify(off.direct.payload?.additionalModelRequestFields) ===
      JSON.stringify({
        output_config: { effort: "low" },
        thinking: { type: "adaptive", display: "omitted" },
      }),
    show(off.direct.payload?.additionalModelRequestFields)
  );
  const off45 = fixture(
    "thinking disabled on claude-sonnet-4.5",
    "claude-sonnet-4.5",
    base("claude-sonnet-4.5", [user("quick")], { thinking: { type: "disabled" } })
  );
  check(
    "thinking disabled on claude-sonnet-4.5: no thinking field (the model has none)",
    !!off45.direct.payload && !off45.direct.payload.additionalModelRequestFields,
    show(off45.direct.payload?.additionalModelRequestFields)
  );
  // Effort values outside Anthropic's list (low ... max). "none" is how TRouteAI itself writes
  // "thinking off"; the old path switched thinking off for it.
  for (const effort of ["none", "ultra"]) {
    fixture(
      `adaptive thinking with output_config.effort "${effort}" (not an Anthropic effort value)`,
      S5,
      base(S5, [user("think")], { thinking: { type: "adaptive" }, output_config: { effort } })
    );
  }
}
{
  const table: Array<[string, Record<string, string | null>]> = [
    ["claude-opus-5.5", { low: "low", medium: "medium", high: "high", xhigh: "xhigh", max: "max" }],
    [
      "claude-sonnet-4-6",
      { low: "low", medium: "medium", high: "high", xhigh: "high", max: "max" },
    ],
    ["claude-sonnet-4.5", { low: null, medium: null, high: null, xhigh: null, max: null }],
  ];
  for (const [model, wants] of table) {
    for (const [effort, want] of Object.entries(wants)) {
      const res = fixture(
        `output_config.effort ${effort} on ${model}`,
        model,
        base(model, [user("go")], {
          thinking: { type: "adaptive", display: "updates" },
          output_config: { effort },
        })
      );
      check(
        `output_config.effort ${effort} on ${model}: Kiro gets ${want ?? "no effort field"}`,
        effortOf(res.direct.payload) === want,
        `effort=${effortOf(res.direct.payload)}`
      );
    }
  }
}
{
  const res = fixture(
    "max_tokens below 32000 with tools",
    S5,
    base(S5, [user("go")], {
      max_tokens: 4096,
      tools: [BASH],
      thinking: { type: "adaptive" },
      output_config: { effort: "low" },
    })
  );
  const p = res.direct.payload;
  check(
    "max_tokens 4096 with tools: the executor cuts at 4096, Kiro's fields carry 32000 on both (R2)",
    p?._clientLimits?.maxTokens === 4096 &&
      res.old.payload?._clientLimits?.maxTokens === 32000 &&
      p?.inferenceConfig?.maxTokens === 32000 &&
      p?.additionalModelRequestFields?.max_tokens === 32000 &&
      res.used.includes("R2"),
    `${show(p?._clientLimits)} ${show(p?.inferenceConfig)}; ${res.detail}`
  );
  const res2 = fixture(
    "max_tokens above the model's output limit, no tools",
    S5,
    base(S5, [user("go")], {
      max_tokens: 1000000,
      output_config: { effort: "high" },
      thinking: { type: "adaptive" },
    })
  );
  const q = res2.direct.payload;
  check(
    "max_tokens 1000000: the thinking envelope is capped to the model, the client limit kept",
    q?._clientLimits?.maxTokens === 1000000 &&
      q?.inferenceConfig?.maxTokens === 1000000 &&
      typeof q?.additionalModelRequestFields?.max_tokens === "number" &&
      q.additionalModelRequestFields.max_tokens < 1000000 &&
      !res2.used.includes("R2"),
    `${show(q?.additionalModelRequestFields)}`
  );
  // A negative max_tokens (the Anthropic API refuses it) is 1 on both paths.
  const neg = fixture(
    "max_tokens -5 (below the Anthropic API's minimum of 1)",
    S5,
    base(S5, [user("go")], { max_tokens: -5 })
  );
  check(
    "max_tokens -5: the executor's limit is 1 on both paths",
    neg.direct.payload?._clientLimits?.maxTokens === 1 &&
      neg.old.payload?._clientLimits?.maxTokens === 1,
    show(neg.direct.payload?._clientLimits)
  );
  const res3 = fixture(
    "stop_sequences",
    S5,
    base(S5, [user("go")], { stop_sequences: ["END", "", 5, "STOP"] })
  );
  check(
    "stop_sequences: the string ones go to the executor in _clientLimits",
    JSON.stringify(res3.direct.payload?._clientLimits?.stop) === JSON.stringify(["END", "STOP"]),
    show(res3.direct.payload?._clientLimits)
  );
  const sampling = {
    temperature: 0.2,
    top_p: 0.9,
    top_k: 40,
    metadata: { user_id: "user_fake_1" },
  };
  const keep = fixture(
    "temperature, top_p, top_k and metadata on claude-sonnet-4.5",
    "claude-sonnet-4.5",
    base("claude-sonnet-4.5", [user("go")], sampling)
  );
  check(
    "sampling on claude-sonnet-4.5: temperature and topP kept, top_k and metadata not sent",
    keep.direct.payload?.inferenceConfig?.temperature === 0.2 &&
      keep.direct.payload?.inferenceConfig?.topP === 0.9 &&
      !/top_?k|topK|metadata|user_fake_1/.test(JSON.stringify(keep.direct.payload)),
    show(keep.direct.payload?.inferenceConfig)
  );
  const drop = fixture(
    "temperature, top_p, top_k and metadata on claude-sonnet-5",
    S5,
    base(S5, [user("go")], sampling)
  );
  check(
    "sampling on claude-sonnet-5 (refuses sampling fields): none sent",
    !!drop.direct.payload &&
      drop.direct.payload.inferenceConfig?.temperature === undefined &&
      drop.direct.payload.inferenceConfig?.topP === undefined,
    show(drop.direct.payload?.inferenceConfig)
  );
  const json = fixture(
    "output_config.format json_schema",
    S5,
    base(S5, [user("give me JSON")], {
      output_config: {
        format: { type: "json_schema", schema: objectSchema({ n: { type: "number" } }) },
      },
    })
  );
  check(
    "structured output: Kiro gets the schema as an instruction in the current message",
    question(json.direct.payload || {}).includes("Reply with exactly one JSON value") &&
      question(json.direct.payload || {}).includes('"n":{"type":"number"}'),
    show(json.direct.payload ? question(json.direct.payload) : json.error, 120)
  );
}
{
  const body = base(
    S5,
    [
      user("go"),
      assistant([toolUse("toolu_09", "Bash", { command: "ls" })]),
      user([result("toolu_09", "x")]),
    ],
    { tools: [BASH], thinking: { type: "adaptive" }, output_config: { effort: "high" } }
  );
  const streamed = fixture("stream true", S5, body, { ...CALL, stream: true });
  const whole = fixture("stream false", S5, body, { ...CALL, stream: false });
  check(
    "stream true and false: the same payload on each path",
    JSON.stringify(streamed.direct.payload) === JSON.stringify(whole.direct.payload) &&
      JSON.stringify(streamed.old.payload) === JSON.stringify(whole.old.payload),
    firstDifference(streamed.direct.payload, whole.direct.payload) || ""
  );
}
{
  const res = fixture(
    "unknown top-level and block fields",
    S5,
    base(
      S5,
      [
        user([
          text("cite this", { citations: [{ type: "char_location", cited_text: "x" }] }),
          { type: "container_upload", file_id: "file_022" },
          {
            type: "search_result",
            source: "https://example.org",
            title: "t",
            content: [text("c")],
          },
        ]),
        assistant([
          text("cited", { citations: null }),
          { type: "mcp_tool_use", id: "mcptoolu_1", name: "x", server_name: "s", input: {} },
        ]),
        user("next"),
      ],
      {
        context_management: { edits: [{ type: "clear_thinking_20251015", keep: "all" }] },
        container: { id: "container_011" },
        mcp_servers: [{ type: "url", url: "https://example.org/mcp", name: "s" }],
        service_tier: "auto",
        inference_geo: "us",
        betas: ["context-1m-2025-08-07"],
      }
    )
  );
  const unknownNames = [
    "context_management",
    "container",
    "mcp_servers",
    "service_tier",
    "inference_geo",
    "citations",
    "search_result",
  ];
  // No field or block type of them reaches Kiro as such (Kiro rejects unknown fields); what the
  // blocks hold reaches the model as text (check-kiro-claude-blocks.mts).
  check(
    "unknown fields: nothing of them reaches Kiro as a field",
    !!res.direct.payload &&
      !new RegExp(unknownNames.map((n) => `"${n}"`).join("|")).test(
        JSON.stringify(res.direct.payload)
      ),
    res.error
  );
  check(
    "unknown fields: the search result and the upload reach the model as text",
    !!res.direct.payload &&
      JSON.stringify(res.direct.payload).includes("[Search result: t (https://example.org)]") &&
      JSON.stringify(res.direct.payload).includes(
        "[A file was uploaded to the code execution container: file_022]"
      ),
    res.error
  );
  // A text block's `text` must be a string; these hold blocks or a number (the Anthropic API
  // refuses them): empty text on the direct path (R7).
  const nested = [{ type: "text", text: [text("nested words")] }];
  for (const [item, messages] of [
    ["in a user turn", [user(nested)]],
    ["in an assistant turn", [user("q"), assistant(nested), user("next")]],
    ["beside other text", [user([text("real"), ...nested, { type: "text", text: 5 }])]],
  ] as const) {
    const res = fixture(
      `a text block whose text is not a string, ${item} (the Anthropic API refuses it)`,
      S5,
      base(S5, messages as unknown as Json[])
    );
    check(
      `a text block whose text is not a string, ${item}: read as empty text (R7)`,
      res.used.includes("R7") && !JSON.stringify(res.direct.payload).includes("nested words"),
      res.detail
    );
  }
  fixture(
    "odd roles (developer, model, tool, none), object content, bare strings and numbers as blocks",
    S5,
    base(S5, [
      { role: "developer", content: "developer note" },
      { content: "a message without a role" },
      user({ type: "text", text: "object content" }),
      user(["bare string", 7, text("real text")]),
      { role: "model", content: "model turn" },
      { role: "tool", content: "tool turn" },
      user("last"),
    ])
  );
  fixture("no messages at all", S5, { model: S5, max_tokens: 100, system: "Prompt." });
  fixture("messages that are not a list", S5, { model: S5, max_tokens: 100, messages: { a: 1 } });
  fixture(
    "a tool_use in a user message and a tool_result in an assistant message",
    S5,
    base(
      S5,
      [
        user([text("q"), toolUse("toolu_u1", "Bash")]),
        user([result("toolu_u1", "r")]),
        assistant([toolUse("toolu_a1", "Bash")]),
        assistant([result("toolu_a1", "r2", { is_error: true }), text("after")]),
        user("next"),
      ],
      { tools: [BASH] }
    )
  );
}
{
  const res = fixture(
    "role system turns inside messages",
    S5,
    base(
      S5,
      [
        user("a"),
        { role: "system", content: "Keep it short." },
        assistant("ok"),
        { role: "system", content: [text("Use metric units.")] },
        user("b"),
      ],
      {
        system: "Main prompt.",
      }
    )
  );
  const json = JSON.stringify(res.direct.payload || {});
  check(
    "system turns: each in <system-reminder> tags where it was",
    json.includes(JSON.stringify(wrap("Keep it short.")).slice(1, -1)) &&
      json.includes(JSON.stringify(wrap("Use metric units.")).slice(1, -1)),
    res.error
  );
  const prefill = fixture(
    "assistant prefill as the last message",
    S5,
    base(S5, [user("Write JSON."), assistant("{")], { thinking: { type: "adaptive" } })
  );
  const p = prefill.direct.payload;
  check(
    "prefill: the last history turn is the prefill, the current message a neutral filler",
    !!p && history(p).at(-1)?.assistantResponseMessage?.content === "{" && question(p) === "...",
    p ? show(history(p).at(-1)) : prefill.error
  );
}
{
  const res = fixture(
    "parallel tool results split over two user turns with text between",
    S5,
    base(
      S5,
      [
        user("read both"),
        assistant([
          toolUse("toolu_10", "Read", { file_path: "/a" }),
          toolUse("toolu_11", "Read", { file_path: "/b" }),
        ]),
        user([result("toolu_10", "A"), text("first one done")]),
        user([result("toolu_11", "B")]),
      ],
      { tools: [READ] }
    )
  );
  const p = res.direct.payload;
  const lists = p ? toolResultLists(p) : [];
  check(
    "split results: one Kiro turn carries both results in call order",
    lists.length === 1 && lists[0][1].map((r) => r.toolUseId).join() === "toolu_10,toolu_11",
    show(lists)
  );
  const res2 = fixture(
    "parallel tool results with assistant text between them",
    S5,
    base(
      S5,
      [
        user("read both"),
        assistant([toolUse("toolu_12", "Read"), toolUse("toolu_13", "Read")]),
        user([result("toolu_12", "A")]),
        assistant("first one done"),
        user([result("toolu_13", "B")]),
        user("go on"),
      ],
      { tools: [READ] }
    )
  );
  const q = res2.direct.payload;
  const lists2 = q ? toolResultLists(q) : [];
  const at = lists2[0]?.[0] ?? -2;
  check(
    "results with text between: still one batch, the text follows as its own turn",
    lists2.length === 1 &&
      lists2[0][1].map((r) => r.toolUseId).join() === "toolu_12,toolu_13" &&
      !!q &&
      history(q)[at + 1]?.assistantResponseMessage?.content === "first one done",
    show(lists2)
  );
  const res3 = fixture(
    "a tool_use without a matching tool_result",
    S5,
    base(
      S5,
      [
        user("two calls"),
        assistant([toolUse("toolu_14", "Bash"), toolUse("toolu_15", "Bash")]),
        user([result("toolu_14", "done")]),
        user("continue"),
      ],
      { tools: [BASH] }
    )
  );
  const t = res3.direct.payload;
  const missing = t
    ? toolResultLists(t)
        .flatMap(([, l]) => l)
        .find((r) => r.toolUseId === "toolu_15")
    : null;
  check(
    "a call without a result: Kiro gets a failed result that says it was interrupted",
    missing?.content?.[0]?.text === INTERRUPTED_TOOL_RESULT && missing?.status === "error",
    show(missing)
  );
  const res4 = fixture(
    "a tool_use as the last message",
    S5,
    base(S5, [user("go"), assistant([text("Running."), toolUse("toolu_16", "Bash")])], {
      tools: [BASH],
    })
  );
  const u = res4.direct.payload;
  check(
    "a closing tool_use: answered by a placeholder in the current message",
    u ? current(u).userInputMessageContext?.toolResults?.[0]?.toolUseId === "toolu_16" : false,
    u ? show(current(u).userInputMessageContext?.toolResults) : res4.error
  );
}
{
  const models: Array<[string, string, string | null]> = [
    ["claude-sonnet-4-6", "claude-sonnet-4.6", "high"],
    ["claude-opus-4-20250514", "claude-opus-4", null],
    ["claude-sonnet-5", "claude-sonnet-5", "high"],
    // The client's own effort comes before the effort the model id names.
    ["claude-opus-5.5-max", "claude-opus-5.5", "high"],
    ["claude-haiku-5.5-thinking", "claude-haiku-5.5", "high"],
    ["claude-haiku-4-5-20251001", "claude-haiku-4.5", null],
    ["claude-sonnet-4.5", "claude-sonnet-4.5", null],
    ["claude-opus-4.8", "claude-opus-4.8", "high"],
    ["gpt-5.6-sol", "gpt-5.6-sol", null],
    ["deepseek-3.2", "deepseek-3.2", null],
  ];
  for (const [model, upstream, effort] of models) {
    const res = fixture(
      `model ${model}`,
      model,
      base(model, [user("hi")], {
        thinking: { type: "adaptive" },
        output_config: { effort: "high" },
      })
    );
    const p = res.direct.payload;
    check(
      `model ${model}: Kiro gets ${upstream} with ${effort ?? "no effort field"}`,
      !!p &&
        current(p).modelId === upstream &&
        history(p).every((h) => !h.userInputMessage || h.userInputMessage.modelId === upstream) &&
        effortOf(p) === effort,
      p ? `${current(p).modelId} effort=${effortOf(p)}` : res.error
    );
  }
  sameError(
    "model claude-sonnet-4.5[1m]",
    "claude-sonnet-4.5[1m]",
    base("claude-sonnet-4.5[1m]", [user("hi")]),
    `The model 'claude-sonnet-4.5[1m]' was not found on Kiro: ${KIRO_UNSUPPORTED_CONTEXT_1M_MESSAGE}`
  );
  sameError(
    "model claude-sonnet-4.5-thinking (no thinking on that model)",
    "claude-sonnet-4.5-thinking",
    base("claude-sonnet-4.5-thinking", [user("hi")])
  );
  sameError("model auto-kiro", "auto-kiro", base("auto-kiro", [user("hi")]));
  sameError("model claude-sonnet-5-agentic", "claude-sonnet-5-agentic", base(S5, [user("hi")]));
  // A model id Kiro cannot serve as asked: 404 not_found_error, as Anthropic's API answers an
  // unknown model, with "model", "not found" and the id in the message (chatCore answers it so
  // and marks no account).
  for (const id of [
    "claude-sonnet-4.5[1m]",
    "claude-sonnet-4.5-thinking",
    "auto-kiro",
    "claude-sonnet-5-agentic",
  ]) {
    for (const direct of [true, false]) {
      let error: { statusCode?: unknown; errorType?: unknown; message?: unknown } = {};
      try {
        if (direct) delete process.env[SWITCH];
        else process.env[SWITCH] = "0";
        translateRequest("claude", "kiro", id, base(S5, [user("hi")]), true, CREDS, "kiro");
      } catch (e) {
        error = e as typeof error;
      } finally {
        if (savedSwitch === undefined) delete process.env[SWITCH];
        else process.env[SWITCH] = savedSwitch;
      }
      check(
        `model ${id} (${direct ? "direct" : "switch off"}): a 404 not_found_error that names the model`,
        error.statusCode === 404 &&
          error.errorType === "not_found_error" &&
          /\bmodel\b/.test(String(error.message)) &&
          String(error.message).includes("not found") &&
          String(error.message).includes(`'${id}'`),
        `${String(error.statusCode)} ${String(error.errorType)} ${String(error.message).slice(0, 80)}`
      );
    }
  }
  sameError("a null content block", S5, base(S5, [user([null])]));
}
{
  const body = base(
    S5,
    [user([text("first question"), text("with details")]), assistant("a"), user("b")],
    {
      system: "Prompt.",
    }
  );
  const withArn = fixture("credentials with a profileArn", S5, body);
  const without = fixture("credentials without a profileArn", S5, body, {
    ...CALL,
    credentials: { providerSpecificData: {} },
  });
  const none = fixture("no credentials", S5, body, { ...CALL, credentials: null });
  check(
    "profileArn: sent when the connection has one, left out otherwise",
    withArn.direct.payload?.profileArn === PROFILE_ARN &&
      !!without.direct.payload &&
      !("profileArn" in without.direct.payload) &&
      !!none.direct.payload &&
      !("profileArn" in none.direct.payload)
  );
  const pre = { messages: [user("the question before compression"), assistant("x")] };
  const viaCreds = fixture("_preCompressionBody in the credentials", S5, body, {
    ...CALL,
    credentials: { ...CREDS, _preCompressionBody: pre },
  });
  const viaOptions = fixture("preCompressionBody as translateRequest's option", S5, body, {
    ...CALL,
    options: { preCompressionBody: pre },
  });
  const id = (r: Result) => r.direct.payload?.conversationState?.conversationId;
  check(
    "pre-compression body: it seeds the conversation id, the same on both paths and both ways",
    !!id(viaCreds) &&
      id(viaCreds) === viaCreds.old.payload?.conversationState?.conversationId &&
      id(viaCreds) === id(viaOptions) &&
      id(viaCreds) !== id(withArn),
    `${id(viaCreds)} ${id(viaOptions)} ${id(withArn)}`
  );
}
{
  // Connections that ask for the OpenAI-format cache_control passthrough (R6).
  const ccSystem = [
    text(BILLING),
    text("You are a coding agent.", { cache_control: { type: "ephemeral" } }),
  ];
  const r1 = fixture(
    "cache_control passthrough on the connection, Claude Code's system blocks",
    S5,
    base(S5, [user([text("hi", { cache_control: { type: "ephemeral" } })])], { system: ccSystem }),
    { ...CALL, cacheSetting: "connection" }
  );
  const r1Plain = differential(S5, base(S5, [user("hi")], { system: ccSystem }));
  check(
    "cache_control passthrough: only the old path changed the system text (R6)",
    r1.used.includes("R6") &&
      history(r1.direct.payload || { conversationState: { history: [] } })[0]?.userInputMessage
        ?.content === wrap("You are a coding agent."),
    r1.detail
  );
  fixture(
    "cache_control passthrough on the connection, a string and an empty block in the system list",
    S5,
    base(
      S5,
      [
        user("hi"),
        assistant([text("ok", { cache_control: { type: "ephemeral" } })]),
        user("again"),
      ],
      {
        system: [
          "plain string entry",
          text(""),
          text("Rules.", { cache_control: { type: "ephemeral" } }),
        ],
      }
    ),
    { ...CALL, cacheSetting: "connection" }
  );
  fixture(
    "cache_control passthrough by the internal flag",
    S5,
    base(S5, [user("hi")], { system: ccSystem }),
    { ...CALL, cacheSetting: "flag" }
  );
  // The option alone (a Claude Code client) changes nothing: Kiro is not a provider that takes
  // OpenAI-format cache_control unless the connection says so.
  const optionOnly = fixture(
    "preserveCacheControl without the connection setting",
    S5,
    base(S5, [user("hi")], { system: ccSystem }),
    { ...CALL, options: { preserveCacheControl: true } }
  );
  check(
    "preserveCacheControl alone: the payload is the one without it on both paths",
    JSON.stringify(optionOnly.direct.payload) === JSON.stringify(r1Plain.direct.payload) &&
      JSON.stringify(optionOnly.old.payload) === JSON.stringify(r1Plain.old.payload),
    firstDifference(optionOnly.old.payload, r1Plain.old.payload) || optionOnly.detail
  );
}
{
  const longDoc = "Runs a shell command and returns its output. ".repeat(240);
  const res = fixture(
    "a tool description over 10000 characters",
    S5,
    base(S5, [user("go")], {
      system: "Prompt.",
      tools: [tool("Bash", longDoc, BASH.input_schema), READ],
    })
  );
  const p = res.direct.payload;
  const spec = p ? current(p).userInputMessageContext?.tools?.[0]?.toolSpecification : null;
  check(
    "long tool description: a pointer in the spec, the text in the system prompt's turn",
    !!p &&
      String(spec?.description).startsWith("[Full documentation in system prompt") &&
      String(history(p)[0]?.userInputMessage?.content).includes("# Tool Documentation") &&
      String(history(p)[0]?.userInputMessage?.content).includes(longDoc.trim()),
    spec ? show(spec.description) : res.error
  );
  fixture(
    "a deferred tool (defer_loading) and a tool without a name",
    S5,
    base(S5, [user("go")], {
      tools: [{ ...READ, defer_loading: true }, { description: "no name" }, { name: "  " }, BASH],
    })
  );
  fixture(
    "consecutive same-role messages and empty content arrays",
    S5,
    base(S5, [user("a"), user([]), assistant([]), assistant("b"), user([text("c")]), user("d")])
  );
  const switches = fixture(
    "the Kiro switches: no thinking sent back, the system turn split only before an answer",
    S5,
    base(
      S5,
      [
        user("q"),
        assistant([{ type: "thinking", thinking: "t", signature: "c2ln" }, text("a")]),
        user("q2"),
      ],
      { system: "Prompt." }
    ),
    { ...CALL, env: { TROUTEAI_KIRO_SEND_THINKING: "0", TROUTEAI_KIRO_SPLIT_SYSTEM: "first" } }
  );
  const sp = switches.direct.payload;
  check(
    "the Kiro switches: the system prompt shares the first turn, no reasoningContent sent",
    !!sp &&
      history(sp)[0]?.userInputMessage?.content === `${timeLine}\n\n${wrap("Prompt.")}\n\nq` &&
      !JSON.stringify(sp).includes("reasoningContent"),
    sp ? show(history(sp)[0]) : switches.error
  );
}
{
  // The switch itself: unset and "1" take the direct path, "0", "false", "off", "no" the old one.
  const body = base(S5, [user("hi")]);
  const marker = (value: string | undefined) => {
    if (value === undefined) delete process.env[SWITCH];
    else process.env[SWITCH] = value;
    const p = translateRequest("claude", "kiro", S5, structuredClone(body), true, CREDS, "kiro");
    return (p as Json)?._answerFormat === "claude";
  };
  const direct = [undefined, "1", ""].map(marker);
  const old = ["0", "false", "off", "no", " OFF "].map(marker);
  check(
    `${SWITCH}: unset, "1" and "" choose the direct path; 0/false/off/no the old one`,
    direct.every(Boolean) && old.every((v) => !v),
    `direct ${direct.join(",")} old ${old.join(",")}`
  );
}

// ---- 2. a request shaped like Claude Code's ---------------------------------------------------
const CC_MODEL = "claude-opus-5.5";
const SIG = (n: number) => Buffer.from(`fake-signature-turn-${n}`).toString("base64");
const ccTools: Json[] = [
  tool("Agent", "Launch an agent for a multi-step task (placeholder).", {
    $schema: "http://json-schema.org/draft-07/schema#",
    type: "object",
    properties: {
      description: { type: "string", description: "A short description of the task" },
      prompt: { type: "string", description: "The task for the agent" },
      subagent_type: { type: "string", description: "The kind of agent to use" },
    },
    required: ["description", "prompt", "subagent_type"],
    additionalProperties: false,
  }),
  tool(
    "Bash",
    "Runs a shell command and returns its output (placeholder). ".repeat(200),
    objectSchema(
      {
        command: { type: "string" },
        timeout: { type: "number" },
        description: { type: "string" },
        run_in_background: { type: "boolean" },
      },
      ["command"]
    )
  ),
  tool(
    "Read",
    "Reads a file (placeholder).",
    objectSchema(
      { file_path: { type: "string" }, offset: { type: "number" }, limit: { type: "number" } },
      ["file_path"]
    )
  ),
  tool(
    "Edit",
    "Replaces text in a file (placeholder).",
    objectSchema(
      {
        file_path: { type: "string" },
        old_string: { type: "string" },
        new_string: { type: "string" },
        replace_all: { type: "boolean", default: false },
      },
      ["file_path", "old_string", "new_string"]
    )
  ),
  tool(
    "Write",
    "Writes a file (placeholder).",
    objectSchema({ file_path: { type: "string" }, content: { type: "string" } }, [
      "file_path",
      "content",
    ])
  ),
  tool(
    "Glob",
    "Finds files by pattern (placeholder).",
    objectSchema({ pattern: { type: "string" }, path: { type: "string" } }, ["pattern"])
  ),
  tool(
    "Grep",
    "Searches file contents (placeholder).",
    objectSchema(
      {
        pattern: { type: "string" },
        path: { type: "string" },
        output_mode: { type: "string", enum: ["content", "files_with_matches", "count"] },
        "-i": { type: "boolean" },
        head_limit: { type: "number" },
      },
      ["pattern"]
    )
  ),
  tool("TodoWrite", "Keeps a task list (placeholder).", {
    type: "object",
    properties: {
      todos: {
        type: "array",
        items: {
          type: "object",
          properties: {
            content: { type: "string", minLength: 1 },
            status: { type: "string", enum: ["pending", "in_progress", "completed"] },
            activeForm: { type: "string" },
          },
          required: ["content", "status", "activeForm"],
          additionalProperties: false,
        },
      },
    },
    required: ["todos"],
    additionalProperties: false,
    $schema: "http://json-schema.org/draft-07/schema#",
  }),
  tool(
    "WebFetch",
    "Fetches a page (placeholder).",
    objectSchema({ url: { type: "string", format: "uri" }, prompt: { type: "string" } }, [
      "url",
      "prompt",
    ])
  ),
  tool(
    "WebSearch",
    "Searches the web (placeholder).",
    objectSchema(
      {
        query: { type: "string", minLength: 2 },
        allowed_domains: { type: "array", items: { type: "string" } },
      },
      ["query"]
    )
  ),
  tool(
    LONG_MCP_1,
    "Searches repositories (placeholder).",
    objectSchema({ topic: { type: "string" } }, ["topic"])
  ),
  tool(
    LONG_MCP_2,
    "Reads the page tree (placeholder).",
    objectSchema({ filter: { type: "string" } })
  ),
  {
    ...tool(
      "mcp__docs__lookup",
      "Looks up documentation (placeholder).",
      objectSchema({ q: { type: "string" } })
    ),
    defer_loading: true,
    cache_control: { type: "ephemeral" },
  },
];
const ccSystemBlocks = [
  text(BILLING),
  text("You are an agent for a command-line coding tool (placeholder identity line)."),
  text("Main instructions (placeholder): be brief, run the tests, never guess paths.", {
    cache_control: { type: "ephemeral" },
  }),
];
const ccMessages: Json[] = [
  user([
    text("<system-reminder>\nThe project uses pnpm (placeholder context).\n</system-reminder>"),
    text("The test in src/math.test.ts fails. Please fix it."),
  ]),
  assistant([
    { type: "thinking", thinking: "Read the test and the code.", signature: SIG(1) },
    text("I'll look at the test and the code first."),
    toolUse("toolu_cc01", "Read", { file_path: "/repo/src/math.test.ts" }),
    toolUse("toolu_cc02", "Grep", { pattern: "export function add", path: "/repo/src" }),
  ]),
  user([
    result("toolu_cc01", [
      text("1\timport { add } from './math';\n2\ttest('add', () => expect(add(1, 2)).toBe(3));"),
    ]),
    result("toolu_cc02", "src/math.ts:1:export function add(a, b) { return a - b; }"),
  ]),
  assistant([
    { type: "thinking", thinking: "add subtracts. Run the test to confirm.", signature: SIG(2) },
    toolUse("toolu_cc03", "Bash", {
      command: "pnpm test src/math.test.ts",
      description: "Run the failing test",
    }),
  ]),
  user([
    result("toolu_cc03", "Exit code 1\nFAIL src/math.test.ts\n  expected 3, received -1", {
      is_error: true,
    }),
  ]),
  assistant([
    {
      type: "thinking",
      thinking: "Check the diagram and the upstream repositories.",
      signature: SIG(3),
    },
    toolUse("toolu_cc04", LONG_MCP_1, { topic: "math" }),
    toolUse("toolu_cc05", "Read", { file_path: "/repo/docs/diagram.png" }),
  ]),
  user([result("toolu_cc04", [text("No matching repositories.")]), result("toolu_cc05", [png()])]),
  assistant([
    { type: "thinking", thinking: "The function subtracts; fix it.", signature: SIG(4) },
    text("The function subtracts instead of adding. Fixing it."),
    toolUse("toolu_cc06", "Edit", {
      file_path: "/repo/src/math.ts",
      old_string: "a - b",
      new_string: "a + b",
    }),
  ]),
  user([
    result("toolu_cc06", "The file /repo/src/math.ts has been updated."),
    text("Thanks. Now run the whole suite."),
  ]),
];
/** A Claude Code request for the first `count` messages, cache markers on the last block only. */
function claudeCodeRequest(count: number): Json {
  const messages = structuredClone(ccMessages.slice(0, count));
  const last = messages.at(-1)?.content;
  if (Array.isArray(last)) last[last.length - 1].cache_control = { type: "ephemeral" };
  return {
    model: CC_MODEL,
    max_tokens: 64000,
    system: ccSystemBlocks,
    tools: ccTools,
    thinking: { type: "adaptive", display: "updates" },
    output_config: { effort: "high" },
    context_management: { edits: [{ type: "clear_thinking_20251015", keep: "all" }] },
    metadata: { user_id: "user_fake_0000_account_fake_session_fake" },
    messages,
    stream: true,
  };
}
{
  const res = fixture("Claude Code request", CC_MODEL, claudeCodeRequest(ccMessages.length));
  const p = res.direct.payload;
  const json = JSON.stringify(p || {});
  const specs = p ? current(p).userInputMessageContext?.tools || [] : [];
  const sanitized = sanitizeKiroTools(specs).tools.map((t: Json) => t.toolSpecification.name);
  const lists = p ? toolResultLists(p) : [];
  const status = (id: string) =>
    lists.flatMap(([, l]) => l).find((r) => r.toolUseId === id)?.status;
  const readImageTurn = p
    ? history(p).find((h) =>
        h.userInputMessage?.userInputMessageContext?.toolResults?.some(
          (r: Json) => r.toolUseId === "toolu_cc05"
        )
      )
    : null;
  check(
    "Claude Code request: every tool reaches Kiro, the long Bash text in the system turn",
    specs.length === ccTools.length &&
      String(
        history(p || { conversationState: { history: [] } })[0]?.userInputMessage?.content
      ).includes("## Tool: Bash"),
    `${specs.length} of ${ccTools.length}`
  );
  check(
    "Claude Code request: no billing line, cache marker, metadata or context_management upstream",
    !!p &&
      !/x-anthropic-billing-header|cache_control|user_fake_0000|clear_thinking|defer_loading/.test(
        json
      )
  );
  check(
    "Claude Code request: effort high, display summarized, max_tokens 64000 for the executor",
    effortOf(p) === "high" &&
      p?.additionalModelRequestFields?.thinking?.display === "summarized" &&
      p?._clientLimits?.maxTokens === 64000,
    show(p?.additionalModelRequestFields)
  );
  check(
    "Claude Code request: each signed thinking goes back with its turn",
    !!p &&
      history(p)
        .map((h) => h.assistantResponseMessage?.reasoningContent?.reasoningText?.signature)
        .filter(Boolean)
        .join() === [SIG(1), SIG(2), SIG(3), SIG(4)].join(),
    `${p ? history(p).filter((h) => h.assistantResponseMessage?.reasoningContent).length : 0} turns`
  );
  check(
    "Claude Code request: parallel calls answered in one batch, the failed Bash as error",
    lists.some(([, l]) => l.map((r) => r.toolUseId).join() === "toolu_cc01,toolu_cc02") &&
      status("toolu_cc03") === "error" &&
      status("toolu_cc01") === "success",
    show(lists.map(([, l]) => l.map((r) => `${r.toolUseId}:${r.status}`)))
  );
  check(
    "Claude Code request: the Read of a picture brings it along, the long MCP name shortened",
    readImageTurn?.userInputMessage?.images?.[0]?.format === "png" &&
      historyToolUses(p || { conversationState: { history: [] } }).some(
        (u) => u.name === kiroToolName(LONG_MCP_1)
      ) &&
      sanitized.includes(kiroToolName(LONG_MCP_1)),
    res.detail
  );
}

// ---- the rules are precise: a change they do not describe is still reported ------------------
{
  const cc = differential(CC_MODEL, claudeCodeRequest(ccMessages.length));
  const small = differential(
    S5,
    base(S5, [user("go")], { max_tokens: 4096, tools: [BASH], thinking: { type: "adaptive" } })
  );
  const resultOf = (p: Json, id: string) =>
    toolResultLists(p)
      .flatMap(([, l]) => l)
      .find((r) => r.toolUseId === id);
  const useOf = (p: Json, name: string) => historyToolUses(p).find((u) => u.name === name);
  const mutations: Array<[string, Pair | null, (p: Json) => void]> = [
    ["a history text", cc.pair, (p) => (history(p)[2].userInputMessage.content += "!")],
    [
      "a success result sent as error",
      cc.pair,
      (p) => (resultOf(p, "toolu_cc01").status = "error"),
    ],
    [
      "an is_error result sent as success",
      cc.pair,
      (p) => (resultOf(p, "toolu_cc03").status = "success"),
    ],
    [
      "a long tool name cut another way",
      cc.pair,
      (p) => (useOf(p, kiroToolName(LONG_MCP_1)).name = LONG_MCP_1.slice(0, 64)),
    ],
    [
      "a long tool name sent in full",
      cc.pair,
      (p) => (useOf(p, kiroToolName(LONG_MCP_1)).name = LONG_MCP_1),
    ],
    ["a short tool name changed", cc.pair, (p) => (useOf(p, "Grep").name = "Grep_")],
    ["the client's max_tokens", cc.pair, (p) => (p._clientLimits.maxTokens = 63999)],
    ["Kiro's maxTokens", cc.pair, (p) => (p.inferenceConfig.maxTokens += 1)],
    ["_answerFormat", cc.pair, (p) => (p._answerFormat = "openai")],
    ["no _answerFormat", cc.pair, (p) => delete p._answerFormat],
    ["the effort", cc.pair, (p) => (p.additionalModelRequestFields.output_config.effort = "max")],
    [
      "the key order of the current message",
      cc.pair,
      (p) => {
        const { content, ...rest } = current(p);
        p.conversationState.currentMessage.userInputMessage = { ...rest, content };
      },
    ],
    [
      "the old path's limit kept for the executor",
      small.pair,
      (p) => (p._clientLimits.maxTokens = 32000),
    ],
    ["no limit for the executor", small.pair, (p) => delete p._clientLimits],
    [
      "the adaptive default effort",
      small.pair,
      (p) => (p.additionalModelRequestFields.output_config.effort = "medium"),
    ],
    [
      "the thinking directive",
      small.pair,
      (p) =>
        (current(p).content = current(p).content.replace(
          /<max_thinking_length>\d+/,
          "<max_thinking_length>999"
        )),
    ],
  ];
  const missed: string[] = [];
  for (const [label, pair, mutate] of mutations) {
    if (!pair) {
      missed.push(`${label} (no payload pair)`);
      continue;
    }
    const changed = structuredClone(pair.direct);
    try {
      mutate(changed);
    } catch {
      missed.push(`${label} (could not change it)`);
      continue;
    }
    if (comparePayloads({ ...pair, direct: changed }).ok) missed.push(label);
  }
  check(
    `the rules are precise: each of ${mutations.length} changes they do not describe is reported`,
    cc.ok &&
      small.ok &&
      small.used.includes("R2") &&
      small.used.includes("R4") &&
      missed.length === 0,
    missed.length ? `not reported: ${missed.join("; ")}` : `${cc.detail}; ${small.detail}`
  );
}

// ---- 3. the prompt-cache prefix: the same conversation turn by turn ---------------------------
// Kiro caches a prompt prefix up to a message boundary, so a later request of a conversation must
// repeat every earlier history entry byte for byte and keep its conversation id; the executor's
// helper-prompt key must not change with the path either.
{
  const executor = new KiroExecutor();
  const helperKey = (model: string, p: Json | null) =>
    p ? kiroHelperPromptKey(executor.transformRequest(model, p, true, CREDS) as Json) : "none";
  /** Each request is the one before plus the assistant's answer and a new user turn. */
  const turnByTurn = (label: string, model: string, requests: Json[]) => {
    let previous: Json | null = null;
    const ids = new Set<string>();
    const keys: string[] = [];
    let same = true;
    let prefix = true;
    let keysEqual = true;
    let detail = "";
    requests.forEach((body, k) => {
      const res = differential(model, body);
      const p = res.direct.payload;
      if (!res.ok || !p) {
        same = false;
        detail ||= `request ${k + 1}: ${res.detail}`;
        return;
      }
      ids.add(p.conversationState.conversationId);
      keys.push(helperKey(model, p));
      if (keys.at(-1) !== helperKey(model, res.old.payload)) {
        keysEqual = false;
        detail ||= `request ${k + 1}: the helper key differs`;
      }
      if (previous) {
        const before = history(previous);
        const now = history(p).slice(0, before.length);
        if (JSON.stringify(now) !== JSON.stringify(before)) {
          prefix = false;
          detail ||= `request ${k + 1}: ${firstDifference(now, before)}`;
        }
      }
      previous = p;
    });
    const n = requests.length;
    check(`${label}, ${n} requests: each payload as on the old path`, same, detail);
    check(`${label}: each history starts with the one before, byte for byte`, prefix, detail);
    check(`${label}: one conversation id for all requests`, ids.size === 1, [...ids].join(" "));
    check(`${label}: kiroHelperPromptKey equal on both paths`, keysEqual, detail);
    return keys;
  };

  const ccKeys = turnByTurn(
    "Claude Code conversation turn by turn",
    CC_MODEL,
    [1, 3, 5, 7, 9].map(claudeCodeRequest)
  );
  check(
    "Claude Code conversation: no helper key (its requests carry tools)",
    ccKeys.length === 5 && ccKeys.every((key) => key === ""),
    ccKeys.map((key) => key.slice(0, 12) || '""').join(",")
  );

  // A helper call (long fixed instructions, no tools): the key exists on its first request only.
  const helperSystem = "Decide whether the command below is safe to run (placeholder). ".repeat(80);
  const helper = (messages: Json[]) =>
    base(CC_MODEL, messages, {
      system: helperSystem,
      max_tokens: 1024,
      thinking: { type: "disabled" },
    });
  const helperKeys = turnByTurn("helper conversation turn by turn", CC_MODEL, [
    helper([user("rm -rf build")]),
    helper([user("rm -rf build"), assistant("unsafe"), user("ls")]),
    helper([user("rm -rf build"), assistant("unsafe"), user("ls"), assistant("safe"), user("pwd")]),
  ]);
  check(
    "helper conversation: a helper key for the first request, none once there is history",
    helperKeys.length === 3 && /^[0-9a-f]{64}$/.test(helperKeys[0]) && helperKeys[1] === "",
    helperKeys.map((key) => key.slice(0, 12) || '""').join(",")
  );
}

// ---- 4. a seeded random corpus ------------------------------------------------------------------
const SEED = Number(process.env.KIRO_CLAUDE_SEED || 424242);
const CORPUS = Math.max(1500, Number(process.env.KIRO_CLAUDE_CORPUS || 2000));
function mulberry32(seed: number) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
const rng = mulberry32(SEED);
const chance = (p: number) => rng() < p;
const int = (lo: number, hi: number) => lo + Math.floor(rng() * (hi - lo + 1));
const pick = <T,>(items: readonly T[]): T => items[Math.floor(rng() * items.length)];
function shuffle<T>(items: T[]): T[] {
  for (let i = items.length - 1; i > 0; i--) {
    const j = Math.floor(rng() * (i + 1));
    [items[i], items[j]] = [items[j], items[i]];
  }
  return items;
}

const WORDS = [
  ..."fix the test build error line file please why".split(" "),
  ..."café naïve 日本語 😀 עברית Ω≈ç <b> {json}".split(" "),
  ...["a\u0301", "\t", "\n", '"quoted"', "\\path"],
];
function randomText(): string {
  const r = rng();
  if (r < 0.04) return "";
  if (r < 0.07) return "   \n ";
  if (r < 0.09) return "long ".repeat(int(100, 800));
  return Array.from({ length: int(1, 10) }, () => pick(WORDS)).join(" ");
}

// Model ids as Claude Code and users write them, Kiro's own ids, and the effort and thinking
// aliases. Both paths refuse the BAD_MODELS ids.
const MODELS = `
  claude-sonnet-5 claude-sonnet-5 claude-opus-5.5 claude-opus-5.5 claude-haiku-5.5
  claude-sonnet-5.5 claude-opus-5 claude-opus-4.8 claude-opus-4.7 claude-sonnet-4-6
  claude-opus-4-6 claude-sonnet-4.5 claude-haiku-4-5-20251001 claude-opus-4-20250514
  claude-opus-5.5-max claude-sonnet-5-low claude-sonnet-5-medium claude-opus-5.5-xhigh
  claude-sonnet-5-high claude-haiku-5.5-thinking claude-sonnet-5-thinking gpt-5.6-sol
  deepseek-3.2 qwen3-coder-next glm-5`
  .trim()
  .split(/\s+/);
const BAD_MODELS =
  "claude-sonnet-4.5[1m] claude-sonnet-4.5-thinking claude-sonnet-5-agentic auto-kiro".split(" ");
const TOOL_POOL: Json[] = [
  BASH,
  READ,
  tool(
    "Edit",
    "Edit a file.",
    objectSchema({ file_path: { type: "string" }, old_string: { type: "string" } })
  ),
  tool("Grep", "Search.", {
    type: "object",
    properties: { pattern: { type: "string" } },
    required: [],
    additionalProperties: false,
  }),
  { name: "Glob", description: "" },
  tool("TodoWrite", "Todos.", {
    type: "object",
    anyOf: [{ properties: { a: { type: "string" } } }, { properties: { b: { type: "number" } } }],
  }),
  tool(LONG_MCP_1, "Long name one."),
  tool(LONG_MCP_2, "Long name two."),
  { ...tool("mcp__docs__lookup", "Deferred."), defer_loading: true },
  WEB_SEARCH,
  WEB_FETCH,
  tool("Huge", "Huge tool documentation. ".repeat(450)),
  { description: "no name" },
  { name: "  Spaced  ", description: "trimmed name", input_schema: "not a schema" },
];
const NAME_POOL = [
  ..."Bash Read Edit Grep Glob mcp__docs__lookup Unlisted web_search".split(" "),
  LONG_MCP_1,
  LONG_MCP_2,
];

const coverage = new Map<string, number>();
const seenFeature = (name: string) => coverage.set(name, (coverage.get(name) || 0) + 1);

// A text-only Kiro model refuses any image (on both paths), so bodies for those models get few
// images; most bodies should reach the payload comparison.
const TEXT_ONLY = new Set(["deepseek-3.2", "qwen3-coder-next", "glm-5"]);
let imageRate = 1;
const withImage = () => chance(imageRate);

// An http URL and a Files API id make both paths refuse a user turn; they stay rare. In an
// assistant turn an http URL is not sent at all.
function randomImage(inAssistant: boolean): Json {
  const r = rng();
  if (r < 0.45) return png();
  if (r < 0.8) return jpeg();
  if (r < 0.98 && !inAssistant) {
    return { type: "image", source: { type: "url", url: `data:image/gif;base64,${PNG}` } };
  }
  if (r < 0.99 || inAssistant) {
    return { type: "image", source: { type: "url", url: "https://example.org/x.png" } };
  }
  return { type: "image", source: { type: "file", file_id: "file_fake" } };
}
function randomDocument(): Json {
  const r = rng();
  if (r < 0.4) return pdfDoc(pick(["a.pdf", "", "<odd>\nname.pdf"]));
  if (r < 0.8) {
    return {
      type: "document",
      source: { type: "text", media_type: "text/plain", data: randomText() },
      ...(chance(0.5) ? { title: "notes" } : {}),
      ...(chance(0.3) ? { citations: { enabled: true } } : {}),
    };
  }
  if (r < 0.9)
    return {
      type: "document",
      source: { type: "base64", media_type: "application/pdf", data: "JVBERi0xLjQK" },
    };
  return { type: "document", source: { type: "url", url: "https://example.org/doc.pdf" } };
}
function randomResultContent(): unknown {
  const r = rng();
  if (r < 0.35) return randomText();
  if (r < 0.5) return [text(randomText()), text(randomText())];
  if (r < 0.6) return withImage() ? [png()] : [text("no picture")];
  if (r < 0.65) return withImage() ? [text("see"), jpeg()] : [text("see")];
  if (r < 0.7) return [pdfDoc()];
  if (r < 0.75) return [];
  if (r < 0.8) return [{ type: "search_result", title: "t", source: "s", content: [text("c")] }];
  if (r < 0.85) return undefined;
  if (r < 0.9) return { odd: "object content" };
  return "";
}
function randomUserBlock(): Json {
  const r = rng();
  if (r < 0.55) {
    seenFeature("block text");
    return text(
      randomText(),
      chance(0.2) ? { cache_control: { type: "ephemeral" } } : chance(0.05) ? { citations: [] } : {}
    );
  }
  if (r < 0.75 && withImage()) {
    seenFeature("block image");
    return randomImage(false);
  }
  if (r < 0.75) return text(randomText());
  if (r < 0.87) {
    seenFeature("block document");
    return randomDocument();
  }
  if (r < 0.93) {
    seenFeature("block unknown");
    return pick([
      { type: "container_upload", file_id: "file_1" },
      { type: "search_result", title: "x", source: "y", content: [] },
      { type: "future_block", data: 1 },
    ]);
  }
  seenFeature("block thinking in a user turn");
  return { type: "thinking", thinking: "user-side thinking", signature: "c2ln" };
}

type Conversation = { messages: Json[]; usedTools: boolean };
function randomConversation(toolNames: string[]): Conversation {
  const messages: Json[] = [];
  let open: string[] = [];
  const issued: string[] = [];
  const answered = new Set<string>();
  let usedTools = false;
  let next = 0;
  let role = chance(0.9) ? "user" : "assistant";
  const count = int(1, 11);
  for (let i = 0; i < count; i++) {
    if (role === "system") {
      seenFeature("role system turn");
      messages.push({ role: "system", content: chance(0.5) ? randomText() : [text(randomText())] });
    } else if (role === "assistant") {
      if (chance(0.06)) {
        seenFeature("string content");
        messages.push(assistant(randomText()));
        open = [];
      } else if (chance(0.05)) {
        seenFeature("empty content array");
        messages.push(assistant([]));
        open = [];
      } else {
        const blocks: Json[] = [];
        const r = rng();
        if (r < 0.35) {
          seenFeature("block thinking");
          blocks.push({
            type: "thinking",
            thinking: randomText(),
            ...(chance(0.7) ? { signature: `c2lnLT${int(0, 99)}=` } : {}),
          });
        } else if (r < 0.43) {
          seenFeature("block redacted_thinking");
          blocks.push({ type: "redacted_thinking", data: chance(0.9) ? `cmVk${int(0, 99)}` : "" });
        }
        const texts = int(0, 2);
        for (let t = 0; t < texts; t++) blocks.push(text(randomText()));
        if (chance(0.05)) {
          seenFeature("block server_tool_use / web_search_tool_result");
          blocks.push(
            {
              type: "server_tool_use",
              id: "srvtoolu_x",
              name: "web_search",
              input: { query: randomText() },
            },
            {
              type: "web_search_tool_result",
              tool_use_id: "srvtoolu_x",
              content: chance(0.8)
                ? [
                    {
                      type: "web_search_result",
                      title: "T",
                      url: "https://example.org",
                      encrypted_content: "x",
                    },
                  ]
                : { type: "web_search_tool_result_error", error_code: "unavailable" },
            }
          );
        }
        if (chance(0.04)) {
          seenFeature("block web_fetch_tool_result");
          blocks.push({
            type: "web_fetch_tool_result",
            tool_use_id: "srvtoolu_y",
            content: chance(0.7)
              ? {
                  type: "web_fetch_result",
                  url: "https://example.org/p",
                  content: {
                    type: "document",
                    source: { type: "text", media_type: "text/plain", data: randomText() },
                  },
                }
              : { type: "web_fetch_tool_error", error_code: "url_not_accessible" },
          });
        }
        if (chance(0.04)) {
          seenFeature("image in an assistant turn");
          blocks.push(randomImage(true));
        }
        if (chance(0.03)) {
          seenFeature("block unknown");
          blocks.push({
            type: "mcp_tool_use",
            id: "mcptoolu_1",
            name: "x",
            server_name: "s",
            input: {},
          });
        }
        const calls: string[] = [];
        if (chance(0.55)) {
          const n = int(1, 3);
          for (let c = 0; c < n; c++) {
            const idMissing = chance(0.03);
            const id = chance(0.03) && issued.length ? pick(issued) : `toolu_r${next++}`;
            const name = toolNames.length && chance(0.85) ? pick(toolNames) : pick(NAME_POOL);
            if (name.length > 64) seenFeature("long tool name in history");
            if (idMissing) seenFeature("tool_use without an id");
            const input = chance(0.8)
              ? { arg: randomText(), n: int(0, 9) }
              : chance(0.5)
                ? JSON.stringify({ s: "x" })
                : chance(0.5)
                  ? "not json"
                  : [1, 2];
            const block: Json = { type: "tool_use", name, input };
            if (!idMissing) {
              block.id = id;
              calls.push(id);
              issued.push(id);
            }
            blocks.push(block);
            seenFeature("block tool_use");
            usedTools = true;
          }
        }
        if (chance(0.15)) shuffle(blocks);
        messages.push(assistant(blocks));
        open = calls;
      }
    } else {
      if (chance(0.12) && open.length === 0) {
        seenFeature("string content");
        messages.push(user(randomText()));
      } else if (chance(0.04) && open.length === 0) {
        seenFeature("empty content array");
        messages.push(user([]));
      } else {
        const results: Json[] = [];
        const answerNow =
          chance(0.2) && open.length > 1 ? open.slice(0, int(1, open.length - 1)) : open;
        if (answerNow !== open) seenFeature("results split over two user turns");
        for (const id of chance(0.25) ? shuffle([...answerNow]) : answerNow) {
          if (chance(0.08)) {
            seenFeature("a call left without a result");
            continue;
          }
          const isError = chance(0.2);
          if (isError) seenFeature("is_error result");
          const content = randomResultContent();
          results.push(
            result(
              id,
              content,
              isError ? { is_error: true } : chance(0.05) ? { is_error: false } : {}
            )
          );
          if (answered.has(id)) seenFeature("duplicate result");
          answered.add(id);
          seenFeature("block tool_result");
          if (chance(0.05)) {
            seenFeature("duplicate result");
            results.push(result(id, "again", chance(0.5) ? { is_error: true } : {}));
          }
        }
        if (chance(0.05)) {
          seenFeature("orphan result");
          results.push(result(`toolu_orphan${int(0, 9)}`, "orphan"));
        }
        if (chance(0.03)) {
          seenFeature("result without a tool_use_id");
          results.push({ type: "tool_result", content: "no id" });
        }
        if (chance(0.03) && issued.length) {
          seenFeature("late result for an older call");
          results.push(result(pick(issued), "late"));
        }
        const others = Array.from({ length: int(results.length ? 0 : 1, 3) }, randomUserBlock);
        const blocks = chance(0.7) ? [...results, ...others] : shuffle([...results, ...others]);
        if (blocks.length && results.length && others.length && blocks[0].type !== "tool_result") {
          seenFeature("tool results after text");
        }
        if (chance(0.02)) {
          seenFeature("tool_use in a user message");
          const id = `toolu_r${next++}`;
          blocks.push(toolUse(id, pick(NAME_POOL)));
          issued.push(id);
        }
        if (chance(0.02)) {
          seenFeature("bare strings and numbers as blocks");
          blocks.push(pick(["bare", 7, true]));
        }
        // Odd roles: normalized before translation (developer, model) or read as a user or an
        // assistant turn (tool, no role).
        const odd = chance(0.03) ? pick(["developer", "model", "tool", undefined]) : "user";
        if (odd !== "user") seenFeature("odd role");
        const content = chance(0.01) ? { type: "text", text: "object content" } : blocks;
        if (!Array.isArray(content)) seenFeature("object content");
        messages.push(odd === undefined ? { content } : { role: odd, content });
        open = open.filter((id) => !answerNow.includes(id));
      }
    }
    if (role === "assistant" && open.length && chance(0.02)) {
      seenFeature("tool_result in an assistant message");
      messages.push(assistant([result(open[0], "from an assistant turn"), text("after")]));
    }
    const r = rng();
    const previousRole = role;
    role =
      r < 0.08
        ? role
        : r < 0.12
          ? "system"
          : role === "user" || role === "system"
            ? "assistant"
            : "user";
    if (role === previousRole && role !== "system") seenFeature("consecutive same-role messages");
  }
  if (messages.at(-1)?.role === "assistant") seenFeature("assistant prefill or tool call last");
  return { messages, usedTools };
}

function randomBody(): { model: string; body: Json; call: Call } {
  const model = chance(0.03) ? pick(BAD_MODELS) : pick(MODELS);
  seenFeature(`model ${model}`);
  const toolsGiven = chance(0.65);
  const tools = toolsGiven ? shuffle([...TOOL_POOL]).slice(0, int(1, 7)) : [];
  const toolNames = tools
    .map((t) => (typeof t.name === "string" ? t.name.trim() : ""))
    .filter(Boolean);
  imageRate = TEXT_ONLY.has(model) ? 0.1 : 1;
  const { messages, usedTools } = randomConversation(toolNames);
  if (!toolsGiven && usedTools) seenFeature("tool history without a tool list");
  const body: Json = { messages };
  const m = rng();
  if (m < 0.85) body.model = model;
  else if (m < 0.92) body.model = "claude-3-haiku-20240307";
  if (toolsGiven) body.tools = tools;
  const s = rng();
  if (s < 0.2) body.system = randomText();
  else if (s < 0.7) {
    const blocks: unknown[] = [];
    if (chance(0.5)) blocks.push(text(BILLING));
    blocks.push(text(randomText(), chance(0.6) ? { cache_control: { type: "ephemeral" } } : {}));
    if (chance(0.3)) blocks.push(text(""));
    if (chance(0.05)) blocks.push("a string entry");
    if (chance(0.3))
      blocks.push(text(randomText(), { cache_control: { type: "ephemeral", ttl: "1h" } }));
    body.system = blocks;
  }
  const t = rng();
  if (t < 0.3)
    body.thinking = {
      type: "adaptive",
      ...(chance(0.6) ? { display: pick(["updates", "omitted", "summarized"]) } : {}),
    };
  else if (t < 0.5)
    body.thinking = {
      type: "enabled",
      budget_tokens: pick([0, 512, 1024, 4000, 10240, 16000, 32000, 131072, 200000]),
    };
  else if (t < 0.6) body.thinking = { type: "disabled" };
  else if (t < 0.62) body.thinking = { type: "enabled" };
  const o = rng();
  if (o < 0.5)
    body.output_config = {
      effort: pick(["low", "medium", "high", "xhigh", "max", "HIGH", "minimal"]),
    };
  else if (o < 0.56)
    body.output_config = {
      format: { type: "json_schema", schema: objectSchema({ ok: { type: "boolean" } }) },
    };
  else if (o < 0.58) body.output_config = { format: { type: "json_object" }, effort: "low" };
  const x = rng();
  if (x < 0.4) body.max_tokens = int(1, 31999);
  else if (x < 0.85) body.max_tokens = pick([32000, 64000, 128000, 1000000]);
  else if (x < 0.9) body.max_tokens = pick([0, 1500.7, "2048", 0.5]);
  if (chance(0.2)) body.temperature = pick([0, 0.2, 1, null]);
  if (chance(0.15)) body.top_p = pick([0.5, 0.9, 1]);
  if (chance(0.1)) body.top_k = 40;
  if (chance(0.2)) body.stop_sequences = chance(0.8) ? ["END", randomText()] : "STOP";
  if (chance(0.3)) body.metadata = { user_id: "user_fake" };
  if (chance(0.25)) {
    seenFeature("unknown top-level fields");
    Object.assign(body, {
      context_management: { edits: [{ type: "clear_thinking_20251015", keep: "all" }] },
      container: { id: "c1" },
      mcp_servers: [{ type: "url", url: "https://example.org/mcp", name: "s" }],
      service_tier: "auto",
      inference_geo: "us",
    });
  }
  if (chance(0.2)) {
    body.tool_choice = pick([
      { type: "auto" },
      { type: "any" },
      { type: "tool", name: "Bash" },
      { type: "none" },
      { type: "auto", disable_parallel_tool_use: true },
      "auto",
    ]);
  }
  const call: Call = { stream: chance(0.5), credentials: CREDS };
  const c = rng();
  if (c < 0.2) call.credentials = { providerSpecificData: {} };
  else if (c < 0.25) call.credentials = null;
  else if (c < 0.4) {
    seenFeature("pre-compression body");
    call.credentials = {
      ...CREDS,
      _preCompressionBody: { messages: structuredClone(messages.slice(0, 2)) },
    };
  }
  if (chance(0.08)) {
    seenFeature("pre-compression body");
    call.options = { preCompressionBody: { messages: [user([text("seed from the option")])] } };
  }
  if (chance(0.05)) call.options = { ...(call.options || {}), signatureNamespace: "conn-fake-1" };
  if (chance(0.1)) {
    seenFeature("cache_control passthrough setting");
    call.cacheSetting = chance(0.7) ? "connection" : "flag";
  }
  // Two draws of the same chance, the second only when the first missed (same cases as before).
  const thinkingOff = chance(0.05);
  if (thinkingOff) call.env = { TROUTEAI_KIRO_SEND_THINKING: "0" };
  else if (chance(0.05)) call.env = { TROUTEAI_KIRO_SPLIT_SYSTEM: "first" };
  return { model, body, call };
}

{
  const before = { ...stats, rules: { ...stats.rules } };
  let differing = 0;
  let thrown = 0;
  let streamChecked = 0;
  const streamDiffers: number[] = [];
  for (let i = 0; i < CORPUS; i++) {
    const { model, body, call } = randomBody();
    const res = differential(model, body, call);
    if (res.error) thrown++;
    // Every fourth body once more with the other stream flag: the direct payload must not move.
    if (i % 4 === 0 && res.direct.payload) {
      const other = translate(true, model, body, {
        ...(call.cacheSetting ? withCacheSetting(call) : call),
        stream: !call.stream,
      });
      streamChecked++;
      if (JSON.stringify(other.payload) !== JSON.stringify(res.direct.payload))
        streamDiffers.push(i);
    }
    if (!res.ok) {
      differing++;
      if (differing <= 8) {
        check(
          `random body #${i} (seed ${SEED}, model ${model}): same payload as the old path`,
          false,
          res.detail
        );
      }
    }
  }
  const compared = stats.compared - before.compared;
  check(
    `random corpus: ${CORPUS} bodies, ${compared} payload pairs equal after the rules`,
    differing === 0,
    differing ? `${differing} bodies differ; the first ones are listed above` : `seed ${SEED}`
  );
  check(
    `random corpus: stream true and false give the same direct payload (${streamChecked} bodies)`,
    streamChecked > 0 && streamDiffers.length === 0,
    streamDiffers.length ? `bodies ${streamDiffers.slice(0, 5).join(", ")}` : ""
  );
  const refusedAlike = stats.sameError - before.sameError;
  check(
    "random corpus: every body a path refuses gets the same error from the other path",
    thrown === refusedAlike && refusedAlike > 0,
    `${refusedAlike} of ${thrown} refused bodies alike`
  );
  const required = [
    ...`block text; block image; block document; block tool_use; block tool_result;
      block thinking; block redacted_thinking; block server_tool_use / web_search_tool_result;
      block web_fetch_tool_result; block unknown; block thinking in a user turn; is_error result;
      orphan result; duplicate result; tool_use without an id; result without a tool_use_id;
      late result for an older call; a call left without a result;
      results split over two user turns; tool results after text; image in an assistant turn;
      empty content array; string content; consecutive same-role messages; role system turn;
      assistant prefill or tool call last; tool history without a tool list;
      long tool name in history; unknown top-level fields; pre-compression body;
      cache_control passthrough setting; tool_use in a user message;
      tool_result in an assistant message; bare strings and numbers as blocks; odd role;
      object content`
      .split(";")
      .map((name) => name.trim()),
    ...MODELS.map((m) => `model ${m}`),
  ];
  const thin = required.filter((f) => (coverage.get(f) || 0) < 10);
  check(
    "random corpus: each block type, odd shape and model is seen at least 10 times",
    thin.length === 0,
    thin.length
      ? thin.map((f) => `${f}: ${coverage.get(f) || 0}`).join("; ")
      : `${required.length} kinds`
  );
}

// ---- 5. captured requests (optional) ----------------------------------------------------------
{
  const source = process.env.KIRO_CLAUDE_CAPTURES;
  if (!source) {
    check("captures: none given (KIRO_CLAUDE_CAPTURES unset), nothing to compare", true);
  } else {
    const files = !existsSync(source)
      ? []
      : statSync(source).isDirectory()
        ? readdirSync(source)
            .filter((f) => f.endsWith(".json"))
            .sort()
            .map((f) => join(source, f))
        : [source];
    // Each entry is {model, body}, or a request body itself (what KIRO_MOCK_CAPTURE_DIR of
    // smoke/claude-code-e2e.mjs writes, one per file, its model with the provider prefix).
    const entries: Array<{ model?: string; body?: Json; file: string }> = [];
    let unreadable = 0;
    for (const file of files) {
      try {
        const parsed = JSON.parse(readFileSync(file, "utf8"));
        for (const e of Array.isArray(parsed) ? parsed : [parsed]) {
          const body = e?.body ?? (Array.isArray(e?.messages) ? e : undefined);
          entries.push({ model: e?.model ?? body?.model, body, file });
        }
      } catch {
        unreadable++;
      }
    }
    let differing = 0;
    let compared = 0;
    for (const [i, entry] of entries.entries()) {
      const model =
        typeof entry.model === "string" ? entry.model.replace(/^(kiro|kr)\//, "") : undefined;
      if (!entry.body || typeof model !== "string") {
        differing++;
        check(`capture #${i} (${entry.file}): has a model and a body`, false);
        continue;
      }
      const res = differential(model, entry.body);
      compared++;
      if (!res.ok) {
        differing++;
        if (differing <= 8)
          check(
            `capture #${i} (${entry.file}, ${model}): same payload as the old path`,
            false,
            res.detail
          );
      }
    }
    check(
      `captures: ${compared} compared from ${files.length} file(s)`,
      files.length > 0 && unreadable === 0 && differing === 0,
      files.length ? `${unreadable} unreadable, ${differing} differ` : `no .json file at ${source}`
    );
  }
}

// ---- summary ----------------------------------------------------------------------------------
const ruleCounts = RULES.map((r) => `${r} ${stats.rules[r]}`).join(", ");
write(
  `\nsummary: ${stats.compared} payload pairs compared, ${stats.sameError} bodies refused ` +
    `with the same error on both paths; payloads per rule: ${ruleCounts}`
);
if (savedSwitch === undefined) delete process.env[SWITCH];
else process.env[SWITCH] = savedSwitch;
KIRO_ENV.forEach((name, i) => {
  if (savedKiroEnv[i] === undefined) delete process.env[name];
  else process.env[name] = savedKiroEnv[i];
});
register("claude", "kiro", realClaudeToKiro);
register("claude", "openai", realClaudeToOpenAI);
write(failed ? `${failed} failed` : "all passed");
process.exit(failed ? 1 : 0);
