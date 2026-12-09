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

/** The client's schema for `name`: the exact spelling first, then case-insensitive. */
function findClientSchema(toolSchemas: ToolSchemaMap, name: string): JsonRecord | null {
  if (!toolSchemas || toolSchemas.size === 0 || !name) return null;
  const exact = toolSchemas.get(name);
  if (exact) return exact;
  const lower = name.toLowerCase();
  for (const [declared, schema] of toolSchemas) {
    if (declared.toLowerCase() === lower) return schema;
  }
  return null;
}

/** The same root coercion and cleaning as buildGeminiTools(), once per client schema. */
function sentParametersSchema(raw: JsonRecord): unknown {
  if (sentSchemaCache.has(raw)) return sentSchemaCache.get(raw);
  let sent: unknown = null;
  try {
    sent = cleanJSONSchemaForAntigravity(toGeminiParametersSchema(raw));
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
 * Remove the synthetic `reason` argument from a Gemini-family tool call. `toolSchemas` holds
 * the client's own parameter schemas by tool name. Returns `args` itself when the tool is
 * unknown or nothing was injected.
 */
export function stripGeminiPlaceholderArgs(
  toolName: string,
  args: unknown,
  toolSchemas: ToolSchemaMap
): unknown {
  if (!isRecord(args)) return args;
  const raw = findClientSchema(toolSchemas, toolName);
  if (!raw) return args;
  return stripAt(sentParametersSchema(raw), args, 0);
}
