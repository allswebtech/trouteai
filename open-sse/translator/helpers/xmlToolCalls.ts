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
 * they are read only when the caller passes `isDeclared` (the request's tool names), and become
 * a call only when they parse as {name, arguments-object} for a declared tool; anything else
 * stays text. Without `isDeclared` only `<invoke>` is read.
 *
 * A held block is not scanned again from its start on every chunk: `state._xmlInvokeScan` keeps
 * how far it was read (the tail for a closing tag split across chunks, the JSON depth and string
 * state), so a long call costs time in proportion to its length, not to its length squared.
 */
import { randomUUID } from "node:crypto";

export interface XmlToolCall {
  id: string;
  name: string;
  args: Record<string, unknown>;
}

/** How far a held block was read, so the next chunk is scanned alone. */
type HoldScan = {
  kind: Candidate["type"];
  /** Length of the held text this scan has read; a buffer of another length is not ours. */
  heldLength: number;
  /** invoke and tag: the last characters read, for a closing tag split across two chunks. */
  tail: string;
  /** tag and text: still before the first non-space character of the body, or inside a JSON body. */
  body: "lead" | "json";
  /** text: the JSON object scanner (as findJsonObjectEnd). */
  depth: number;
  inString: boolean;
  escape: boolean;
};

type HoldState = { _xmlInvokeBuffer?: string; _xmlInvokeScan?: HoldScan | null };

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

function findEarliestCandidate(text: string, jsonShapes: boolean): Candidate | null {
  let earliest: Candidate | null = null;
  const invoke = text.match(INVOKE_START_RE);
  if (invoke) earliest = { type: "invoke", index: invoke.index!, match: invoke };
  if (!jsonShapes) return earliest;
  const tag = text.indexOf(TOOL_CALL_TAG);
  if (tag !== -1 && (!earliest || tag < earliest.index)) earliest = { type: "tag", index: tag };
  const prefix = text.match(TOOL_CALL_TEXT_RE);
  if (prefix && (!earliest || prefix.index! < earliest.index)) {
    earliest = { type: "text", index: prefix.index!, match: prefix };
  }
  return earliest;
}

// The start of an opener the text may still complete, if the text ends inside one: a prefix of
// `<invoke name="…">` (and, with the JSON shapes, of `<tool_call>` or `TOOL_CALL name:`).
// Bounded: a tail longer than any opener with a 128-character tool name is text.
const MAX_PARTIAL_OPENER = 160;
const PARTIAL_TEXT_CALL_RE =
  /(?:TOOL_CALL\s{1,8}[A-Za-z0-9_.-]{0,128}|TOOL_CALL|TOOL_CAL|TOOL_CA|TOOL_C|TOOL_|TOOL|TOO|TO|T)$/;

function isPartialInvokeOpener(tail: string): boolean {
  const head = "<invoke";
  if (tail.length <= head.length) return head.startsWith(tail);
  const spaced = /^<invoke\s+/.exec(tail);
  if (!spaced) return false;
  const rest = tail.slice(spaced[0].length);
  if ('name="'.startsWith(rest)) return true;
  if (!rest.startsWith('name="')) return false;
  const quote = rest.indexOf('"', 6);
  // Still inside the name, or only spaces after its closing quote (the `>` has not come yet).
  return quote === -1 || /^\s*$/.test(rest.slice(quote + 1));
}

function partialOpenerStart(text: string, jsonShapes: boolean): number {
  const from = Math.max(0, text.length - MAX_PARTIAL_OPENER);
  const lt = text.lastIndexOf("<");
  let start = -1;
  if (lt >= from) {
    const tail = text.slice(lt);
    if (isPartialInvokeOpener(tail) || (jsonShapes && TOOL_CALL_TAG.startsWith(tail))) start = lt;
  }
  if (jsonShapes) {
    const match = PARTIAL_TEXT_CALL_RE.exec(text.slice(from));
    if (match && (start === -1 || from + match.index < start)) start = from + match.index;
  }
  return start;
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

/**
 * Read `chunk` into a held block's scan. True when the block may now be complete, or shows it is
 * prose after all: the caller then parses the whole held text once. False: it is still open.
 * `bodyStart` skips the opening tag or prefix (only on the first read).
 */
function readIntoScan(scan: HoldScan, chunk: string, bodyStart = 0): boolean {
  scan.heldLength += chunk.length;
  if (scan.kind !== "text") {
    const close = scan.kind === "invoke" ? INVOKE_END : TOOL_CALL_TAG_END;
    const window = scan.tail + chunk;
    if (window.indexOf(close) !== -1) return true;
    scan.tail = window.slice(-(close.length - 1));
    if (scan.kind === "invoke") return false;
  }
  let i = bodyStart;
  if (scan.body === "lead") {
    const rest = chunk.slice(i);
    const trimmed = rest.trimStart();
    if (!trimmed) return false;
    // Only a JSON body can make a call: anything else is prose, released at once.
    if (trimmed[0] !== "{") return true;
    scan.body = "json";
    i += rest.length - trimmed.length;
  }
  // A tag block ends only at its closing tag (searched above).
  if (scan.kind === "tag") return false;
  for (; i < chunk.length; i++) {
    const c = chunk.charCodeAt(i);
    if (scan.escape) scan.escape = false;
    else if (scan.inString) {
      if (c === 92 /* \ */) scan.escape = true;
      else if (c === 34 /* " */) scan.inString = false;
    } else if (c === 34) scan.inString = true;
    else if (c === 123 /* { */) scan.depth++;
    else if (c === 125 /* } */ && --scan.depth === 0) return true;
  }
  return false;
}

/** The scan of a block that starts `rest` and is still open (null if it cannot be followed). */
function startScan(first: Candidate, rest: string): HoldScan | null {
  const scan: HoldScan = {
    kind: first.type,
    heldLength: 0,
    tail: "",
    body: "lead",
    depth: 0,
    inString: false,
    escape: false,
  };
  const headerLength = first.type === "tag" ? TOOL_CALL_TAG.length : first.match![0].length;
  // The parser has just found it open, so this reads as open too; if not, the next chunk
  // parses the whole held text instead.
  return readIntoScan(scan, rest, headerLength) ? null : scan;
}

/**
 * Take the textual tool calls out of `text` (with what an earlier chunk left open in front).
 * Returns the text without them and the calls in order; an unfinished block waits in the state.
 * `isDeclared`, when given, says whether a name is one of the request's tools; without it the
 * JSON shapes are not read (see the file comment).
 */
export function extractXmlInvokeBlocks(
  text: string,
  state: HoldState,
  isDeclared?: (name: string) => boolean
): { cleaned: string; toolCalls: XmlToolCall[] } {
  const toolCalls: XmlToolCall[] = [];
  const held = state._xmlInvokeBuffer || "";
  const scan = state._xmlInvokeScan;
  state._xmlInvokeBuffer = "";
  state._xmlInvokeScan = null;

  // A held block reads only the new text; the whole held text is parsed once, when it may close.
  if (held && scan && scan.heldLength === held.length && !readIntoScan(scan, text)) {
    const grown = held + text;
    if (grown.length > MAX_HELD_CHARS) return { cleaned: grown, toolCalls };
    state._xmlInvokeBuffer = grown;
    state._xmlInvokeScan = scan;
    return { cleaned: "", toolCalls };
  }

  let remaining = held + text;
  let cleaned = "";
  while (remaining.length > 0) {
    const first = findEarliestCandidate(remaining, !!isDeclared);
    if (!first) {
      // An opener cut by the chunk boundary (`ready<inv` + `oke name="Grep">…`) waits for the
      // next chunk; without the hold neither half matches and the call reached the client as text.
      const opener = partialOpenerStart(remaining, !!isDeclared);
      cleaned += opener === -1 ? remaining : remaining.slice(0, opener);
      if (opener !== -1) state._xmlInvokeBuffer = remaining.slice(opener);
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
      else {
        state._xmlInvokeBuffer = rest;
        state._xmlInvokeScan = startScan(first, rest);
      }
      break;
    }
    if (consumed.passthrough) cleaned += consumed.passthrough;
    if (consumed.toolCall) toolCalls.push(consumed.toolCall);
    remaining = rest.slice(consumed.length);
  }

  return { cleaned, toolCalls };
}
