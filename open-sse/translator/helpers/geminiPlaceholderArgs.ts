// Drop the synthetic `reason` argument from Gemini/Antigravity tool calls.
//
// cleanJSONSchemaForAntigravity() gives every object schema without properties a required
// `reason` property, because Gemini rejects an OBJECT with empty `properties` and Claude on
// Antigravity needs one required property. The model then fills it, and a strict client refuses
// the call: Claude Code answers "An unexpected parameter 'reason' was provided" for its
// parameter-less tools. The request keeps the placeholder; this removes the argument again, only
// at the object positions where the cleaner added it for that tool's own schema. A `reason` the
// client declared is kept.

import {
  cleanJSONSchemaForAntigravity,
  GEMINI_PLACEHOLDER_KEY,
  GEMINI_PLACEHOLDER_SCHEMA,
} from "./geminiHelper.ts";
import { toGeminiParametersSchema } from "./geminiToolsSanitizer.ts";
import { getGeminiToolDeclarations } from "../response/openai-responses/toolSchemas.ts";

type JsonRecord = Record<string, unknown>;

/** Tool schemas of the client's request by tool name (extractToolSchemaMap). */
export type ToolSchemaMap = Map<string, JsonRecord> | null | undefined;

// Client parameter schema -> the schema sent upstream (null when it cannot be rebuilt). Keyed by
// the schema object, so an entry lives only as long as its request does.
const sentSchemaCache = new WeakMap<object, unknown>();

function isRecord(value: unknown): value is JsonRecord {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function hasOwn(record: JsonRecord, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(record, key);
}

/** The entry for `name` in a map: the exact spelling first, then case-insensitive. */
function findByName<T>(entries: Map<string, T>, name: string): T | null {
  if (entries.size === 0 || !name) return null;
  const exact = entries.get(name);
  if (exact !== undefined) return exact;
  const lower = name.toLowerCase();
  for (const [declared, value] of entries) {
    if (declared.toLowerCase() === lower) return value;
  }
  return null;
}

function hasName(names: Set<string>, name: string): boolean {
  if (names.size === 0 || !name) return false;
  if (names.has(name)) return true;
  const lower = name.toLowerCase();
  for (const declared of names) {
    if (declared.toLowerCase() === lower) return true;
  }
  return false;
}

// What buildGeminiTools() sends for a tool declared without parameters, built on first use.
let sentSchemaWithoutParameters: unknown;
function sentSchemaForNoParameters(): unknown {
  if (sentSchemaWithoutParameters === undefined) {
    sentSchemaWithoutParameters = cleanJSONSchemaForAntigravity(
      toGeminiParametersSchema(undefined)
    );
  }
  return sentSchemaWithoutParameters;
}

/**
 * The schema this tool was sent upstream with. The client's own schema is rebuilt as the request
 * built it; a body already in Gemini shape gives the sent schema itself (by the name sent, which
 * the answer restores, so both names are tried); a tool declared without parameters was sent
 * with the cleaner's placeholder object.
 */
function findSentSchema(toolSchemas: ToolSchemaMap, name: string, sentName: string): unknown {
  if (!toolSchemas) return null;
  const raw = findByName(toolSchemas, name);
  if (raw) return sentParametersSchema(raw);
  const declarations = getGeminiToolDeclarations(toolSchemas);
  if (!declarations) return null;
  const sent = findByName(declarations.sent, sentName) ?? findByName(declarations.sent, name);
  if (sent) return sent;
  if (hasName(declarations.withoutSchema, name) || hasName(declarations.withoutSchema, sentName)) {
    return sentSchemaForNoParameters();
  }
  return null;
}

/** The same root coercion and cleaning as buildGeminiTools(), once per client schema. */
function sentParametersSchema(raw: JsonRecord): unknown {
  if (sentSchemaCache.has(raw)) return sentSchemaCache.get(raw);
  let sent: unknown = null;
  try {
    sent = cleanJSONSchemaForAntigravity(toGeminiParametersSchema(raw), { location: "tools" });
  } catch {
    // The request already cleaned this schema; if it cannot be rebuilt here, args stay as they are.
    sent = null;
  }
  sentSchemaCache.set(raw, sent);
  return sent;
}

function isPlaceholderProperties(properties: JsonRecord): boolean {
  const keys = Object.keys(properties);
  if (keys.length !== 1 || keys[0] !== GEMINI_PLACEHOLDER_KEY) return false;
  const placeholder = properties[GEMINI_PLACEHOLDER_KEY];
  return (
    isRecord(placeholder) &&
    placeholder.type === GEMINI_PLACEHOLDER_SCHEMA.type &&
    placeholder.description === GEMINI_PLACEHOLDER_SCHEMA.description
  );
}

/** Array arm of stripAt(): each item against `items`; a copy only when an item changed. */
function stripArrayItems(itemsSchema: unknown, value: unknown[], depth: number): unknown[] {
  if (!isRecord(itemsSchema)) return value;
  let changed = false;
  const next = value.map((item) => {
    const stripped = stripAt(itemsSchema, item, depth + 1);
    if (stripped !== item) changed = true;
    return stripped;
  });
  return changed ? next : value;
}

// Model output is untrusted: the walk follows the schema, which the client sent and the request
// already cleaned, and stops at a depth no real tool schema reaches.
const MAX_DEPTH = 64;

/** Walk `value` alongside the sent schema; returns a copy only where something was removed. */
function stripAt(schema: unknown, value: unknown, depth: number): unknown {
  if (depth > MAX_DEPTH || !isRecord(schema)) return value;
  if (Array.isArray(value)) return stripArrayItems(schema.items, value, depth);
  if (!isRecord(value) || !isRecord(schema.properties)) return value;

  const properties = schema.properties;
  let out = value;
  if (isPlaceholderProperties(properties) && hasOwn(value, GEMINI_PLACEHOLDER_KEY)) {
    out = { ...value };
    delete out[GEMINI_PLACEHOLDER_KEY];
  }
  for (const [key, child] of Object.entries(out)) {
    if (key === "__proto__" || !hasOwn(properties, key)) continue;
    const stripped = stripAt(properties[key], child, depth + 1);
    if (stripped === child) continue;
    if (out === value) out = { ...value };
    out[key] = stripped;
  }
  return out;
}

/**
 * Remove the synthetic `reason` argument from a Gemini-family tool call. `toolSchemas` is the
 * request's map (extractToolSchemaMap); `toolName` is the restored client name and `sentName`
 * the name Gemini answered with. Returns `args` itself when the tool is unknown or nothing was
 * injected.
 */
export function stripGeminiPlaceholderArgs(
  toolName: string,
  args: unknown,
  toolSchemas: ToolSchemaMap,
  sentName: string = toolName
): unknown {
  if (!isRecord(args)) return args;
  const schema = findSentSchema(toolSchemas, toolName, sentName);
  if (!schema) return args;
  return stripAt(schema, args, 0);
}
