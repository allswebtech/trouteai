/**
 * Tool calls that some models write into the answer text instead of the structured tool_calls
 * field, turned into tool calls for a Claude client. Three shapes are read:
 *
 *   <invoke name="Bash"><parameter name="command">ls</parameter></invoke>      (Dracarys and others)
 *   <tool_call>{"name":"Bash","arguments":{"command":"ls"}}</tool_call>       (DeepSeek, Qwen)
 *   TOOL_CALL Read: {"file_path":"/a"}                                         (DeepSeek, Qwen)
 *
 * Without this the block reached Claude Code as plain text: it showed the raw markup and the
 * turn stalled instead of running the tool. A block still open at the end of a chunk is held in
 * `state._xmlInvokeBuffer` until a later chunk closes it.
 *
 * The two JSON shapes look like something a model could also write as an example in prose, so
 * they become a call only when they parse as {name, arguments-object} and, when the request's
 * tool names are known (`isDeclared`), only for a declared tool; anything else stays text.
 */
import { randomUUID } from "node:crypto";

export interface XmlToolCall {
  id: string;
  name: string;
  args: Record<string, unknown>;
}

type HoldState = { _xmlInvokeBuffer?: string };

/** What one textual call at the head of the text gives: its length and a call or plain text. */
type Consumed = { length: number; toolCall?: XmlToolCall; passthrough?: string };

const INVOKE_START_RE = /<invoke\s+name="([^"]*)"\s*>/;
const INVOKE_END = "</invoke>";
const TOOL_CALL_TAG = "<tool_call>";
const TOOL_CALL_TAG_END = "</tool_call>";
const TOOL_CALL_TEXT_RE = /TOOL_CALL\s{1,8}([A-Za-z0-9_.-]{1,128}):[ \t]*/;
const PARAMETER_RE = /<parameter\s+name="([^"]*)"[^>]*>([\s\S]*?)<\/parameter>/g;

// A block that never closes is released as text once this much is held: memory stays bounded,
// and no real tool call is this long.
const MAX_HELD_CHARS = 4_000_000;

type Candidate = { type: "invoke" | "tag" | "text"; index: number; match?: RegExpMatchArray };

function findEarliestCandidate(text: string): Candidate | null {
  let earliest: Candidate | null = null;
  const invoke = text.match(INVOKE_START_RE);
  if (invoke) earliest = { type: "invoke", index: invoke.index!, match: invoke };
  const tag = text.indexOf(TOOL_CALL_TAG);
  if (tag !== -1 && (!earliest || tag < earliest.index)) earliest = { type: "tag", index: tag };
  const prefix = text.match(TOOL_CALL_TEXT_RE);
  if (prefix && (!earliest || prefix.index! < earliest.index)) {
    earliest = { type: "text", index: prefix.index!, match: prefix };
  }
  return earliest;
}

function newCallId(): string {
  return `toolu_xml_${randomUUID().replace(/-/g, "")}`;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

function parseInvokeBlock(rest: string, startMatch: RegExpMatchArray): Consumed | null {
  const end = rest.indexOf(INVOKE_END);
  if (end === -1) return null;
  const innerXml = rest.slice(startMatch[0].length, end);
  const args: Record<string, unknown> = {};
  PARAMETER_RE.lastIndex = 0;
  let pm: RegExpExecArray | null;
  while ((pm = PARAMETER_RE.exec(innerXml)) !== null) {
    // defineProperty: a parameter named __proto__ stays data instead of changing the prototype.
    Object.defineProperty(args, pm[1], {
      value: pm[2].trim(),
      enumerable: true,
      writable: true,
      configurable: true,
    });
  }
  return {
    length: end + INVOKE_END.length,
    toolCall: { id: newCallId(), name: startMatch[1], args },
  };
}

/** {name, arguments} from a JSON tool call, or null when it is not one. */
function jsonToolCall(
  parsed: unknown,
  isDeclared?: (name: string) => boolean
): { name: string; args: Record<string, unknown> } | null {
  if (!isPlainObject(parsed)) return null;
  const name = parsed.name ?? parsed.tool_name;
  if (typeof name !== "string" || !name.trim()) return null;
  let args: unknown = parsed.arguments ?? parsed.args ?? parsed.parameters ?? {};
  if (typeof args === "string") {
    try {
      args = JSON.parse(args);
    } catch {
      return null;
    }
  }
  if (!isPlainObject(args)) return null;
  if (isDeclared && !isDeclared(name.trim())) return null;
  return { name: name.trim(), args };
}

function parseToolCallTag(rest: string, isDeclared?: (name: string) => boolean): Consumed | null {
  const end = rest.indexOf(TOOL_CALL_TAG_END);
  if (end === -1) {
    // Only a JSON body can make a call: anything else after the tag is prose, not held.
    const body = rest.slice(TOOL_CALL_TAG.length).trimStart();
    if (body && body[0] !== "{")
      return { length: TOOL_CALL_TAG.length, passthrough: TOOL_CALL_TAG };
    return null;
  }
  const length = end + TOOL_CALL_TAG_END.length;
  let parsed: unknown;
  try {
    parsed = JSON.parse(rest.slice(TOOL_CALL_TAG.length, end));
  } catch {
    return { length, passthrough: rest.slice(0, length) };
  }
  const call = jsonToolCall(parsed, isDeclared);
  if (!call) return { length, passthrough: rest.slice(0, length) };
  return { length, toolCall: { id: newCallId(), ...call } };
}

/** Index just past the first balanced JSON object at the start of `text`, or -1 if still open. */
function findJsonObjectEnd(text: string): number {
  let depth = 0;
  let inString = false;
  let escape = false;
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    if (escape) escape = false;
    else if (inString) {
      if (c === 92 /* \ */) escape = true;
      else if (c === 34 /* " */) inString = false;
    } else if (c === 34) inString = true;
    else if (c === 123 /* { */) depth++;
    else if (c === 125 /* } */ && --depth === 0) return i + 1;
  }
  return -1;
}

function parseToolCallText(
  rest: string,
  startMatch: RegExpMatchArray,
  isDeclared?: (name: string) => boolean
): Consumed | null {
  const prefixLength = startMatch[0].length;
  const after = rest.slice(prefixLength);
  if (!after.trim()) return null;
  const lead = after.length - after.trimStart().length;
  if (after[lead] !== "{")
    return { length: prefixLength, passthrough: rest.slice(0, prefixLength) };
  const jsonEnd = findJsonObjectEnd(after.slice(lead));
  if (jsonEnd === -1) return null;
  const length = prefixLength + lead + jsonEnd;
  let args: unknown;
  try {
    args = JSON.parse(after.slice(lead, lead + jsonEnd));
  } catch {
    return { length, passthrough: rest.slice(0, length) };
  }
  const call = jsonToolCall({ name: startMatch[1], arguments: args }, isDeclared);
  if (!call) return { length, passthrough: rest.slice(0, length) };
  return { length, toolCall: { id: newCallId(), ...call } };
}

/** False when a held JSON-shaped block already shows a body that is not a JSON object. */
function jsonBodyMayFollow(held: string): boolean {
  let body: string;
  if (held.startsWith(TOOL_CALL_TAG)) body = held.slice(TOOL_CALL_TAG.length, 256);
  else if (held.startsWith("TOOL_CALL")) {
    const head = held.slice(0, 256);
    const prefix = head.match(TOOL_CALL_TEXT_RE);
    if (!prefix || prefix.index !== 0) return true;
    body = head.slice(prefix[0].length);
  } else return true;
  const trimmed = body.trimStart();
  return trimmed === "" || trimmed[0] === "{";
}

/**
 * Take the textual tool calls out of `text` (with what an earlier chunk left open in front).
 * Returns the text without them and the calls in order; an unfinished block waits in the state.
 * `isDeclared`, when given, says whether a name is one of the request's tools (JSON shapes only).
 */
export function extractXmlInvokeBlocks(
  text: string,
  state: HoldState,
  isDeclared?: (name: string) => boolean
): { cleaned: string; toolCalls: XmlToolCall[] } {
  const toolCalls: XmlToolCall[] = [];
  const held = state._xmlInvokeBuffer || "";
  state._xmlInvokeBuffer = "";

  // A held block can only close on a ">" (a closing tag) or a "}" (the end of a JSON object):
  // without one in the new text nothing can change, so it is not scanned again (unless the new
  // text shows that a JSON shape was prose after all).
  if (
    held &&
    text.indexOf(">") === -1 &&
    text.indexOf("}") === -1 &&
    jsonBodyMayFollow(held + text)
  ) {
    const grown = held + text;
    if (grown.length <= MAX_HELD_CHARS) {
      state._xmlInvokeBuffer = grown;
      return { cleaned: "", toolCalls };
    }
    return { cleaned: grown, toolCalls };
  }

  let remaining = held + text;
  let cleaned = "";
  while (remaining.length > 0) {
    const first = findEarliestCandidate(remaining);
    if (!first) {
      cleaned += remaining;
      break;
    }
    cleaned += remaining.slice(0, first.index);
    const rest = remaining.slice(first.index);
    const consumed =
      first.type === "invoke"
        ? parseInvokeBlock(rest, first.match!)
        : first.type === "tag"
          ? parseToolCallTag(rest, isDeclared)
          : parseToolCallText(rest, first.match!, isDeclared);
    if (!consumed) {
      if (rest.length > MAX_HELD_CHARS) cleaned += rest;
      else state._xmlInvokeBuffer = rest;
      break;
    }
    if (consumed.passthrough) cleaned += consumed.passthrough;
    if (consumed.toolCall) toolCalls.push(consumed.toolCall);
    remaining = rest.slice(consumed.length);
  }

  return { cleaned, toolCalls };
}
