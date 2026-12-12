/**
 * Coerce tool-schema value *shapes* that are legal (or tolerated) JSON Schema but are not
 * Schema objects, which Gemini's Schema proto and the Codex / OpenAI Responses validator both
 * reject. MCP tool servers and skill generators emit them, and one such tool fails the whole
 * request on every account:
 *
 *   properties: { value: "object" }       a bare type name where a Schema belongs
 *   properties: ["a", { name: "b", … }]   a list instead of a name -> schema map
 *   items: "string" / anyOf: ["integer"]  shorthand string sub-schemas
 *   items: [{…}, {…}]                     tuple validation; `items` must be one Schema
 *
 * Copy-on-write: returns the original reference when nothing changed and never mutates its
 * input. Data-valued keywords (`default`, `enum`, …) and vendor extensions are never walked.
 */

type JsonRecord = Record<string, unknown>;

export interface SchemaValueShapeOptions {
  /**
   * Keep `true` / `false` boolean schemas. OpenAI/Codex accept them; Gemini's proto does not,
   * so there a boolean property becomes a string schema and a boolean single slot is dropped.
   * Default: true.
   */
  allowBooleanSchemas?: boolean;
  /**
   * Keep an unrecognised bare type name (`"int32"`, `"dict"`) as `{ type }` for a later pass to
   * map. Default: false, it becomes `"string"`.
   */
  keepUnknownTypeNames?: boolean;
  /** Coerce string counts for `minContains` and `maxContains`. Default: false. */
  coerceContainsCounts?: boolean;
  /** Drop the `uniqueItems` keyword that the Codex validator rejects. Default: false. */
  stripUniqueItems?: boolean;
}

type ShapeOptions = Required<SchemaValueShapeOptions>;

const DROP = Symbol("drop");
// Past this depth a node is returned as it is; real tool schemas are far shallower.
const MAX_DEPTH = 64;

export const CONTAINS_COUNT_KEYWORDS = new Set(["minContains", "maxContains"]);

/** A `minContains` / `maxContains` written as a digit string becomes the number. */
export function coerceContainsCount(value: unknown): unknown {
  if (typeof value !== "string") return value;
  const trimmed = value.trim();
  if (!/^\d+$/.test(trimmed)) return value;
  const count = Number(trimmed);
  return Number.isSafeInteger(count) ? count : value;
}

const JSON_SCHEMA_TYPE_NAMES = new Set([
  "string",
  "number",
  "integer",
  "boolean",
  "array",
  "object",
  "null",
]);

// Keywords whose value is data, not a schema: never walked.
const DATA_KEYWORDS = new Set(["default", "enum", "const", "examples", "example", "required"]);

// Keys whose value is a map of name -> schema (the keys are names, not keywords).
const SCHEMA_MAP_KEYWORDS = new Set([
  "$defs",
  "definitions",
  "patternProperties",
  "dependentSchemas",
]);

const SCHEMA_LIST_KEYWORDS = new Set(["anyOf", "oneOf", "allOf", "prefixItems"]);

const SINGLE_SCHEMA_KEYWORDS = new Set([
  "additionalProperties",
  "unevaluatedProperties",
  "propertyNames",
  "contains",
  "not",
  "if",
  "then",
  "else",
  "additionalItems",
  "unevaluatedItems",
  "contentSchema",
]);

function isPlainObject(value: unknown): value is JsonRecord {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

// A bare type name used where a Schema belongs means "any value of this type"; an unknown name
// becomes a string schema, or stays as it is for a later pass (keepUnknownTypeNames).
function schemaFromTypeName(value: string, options: ShapeOptions): JsonRecord {
  const hint = value.trim();
  const lower = hint.toLowerCase();
  if (JSON_SCHEMA_TYPE_NAMES.has(lower)) return { type: lower };
  return { type: options.keepUnknownTypeNames && hint ? hint : "string" };
}

// The same scoring as the Gemini anyOf/oneOf flattener: object > array > typed.
function selectMostInformative(variants: JsonRecord[]): JsonRecord {
  let best = variants[0];
  let bestScore = -1;
  for (const variant of variants) {
    let score = 0;
    if (variant.type === "object" || variant.properties) score = 3;
    else if (variant.type === "array" || variant.items) score = 2;
    else if (variant.type && variant.type !== "null") score = 1;
    if (score > bestScore) {
      bestScore = score;
      best = variant;
    }
  }
  return best;
}

/**
 * One value in a schema position. In a map (`properties`, `$defs`, …) an unusable value
 * becomes a string schema so the entry stays usable; in a single slot it is dropped.
 */
function coerceSchemaPosition(
  value: unknown,
  options: ShapeOptions,
  inMap: boolean,
  depth: number
): unknown {
  if (isPlainObject(value)) return coerceSchemaNode(value, options, depth);
  if (typeof value === "string") return schemaFromTypeName(value, options);
  if (typeof value === "boolean" && options.allowBooleanSchemas) return value;
  return inMap ? { type: "string" } : DROP;
}

function coerceSchemaMap(map: JsonRecord, options: ShapeOptions, depth: number): JsonRecord {
  let next: JsonRecord | null = null;
  for (const [name, value] of Object.entries(map)) {
    const coerced = coerceSchemaPosition(value, options, true, depth);
    if (coerced === value) continue;
    next ??= { ...map };
    next[name] = coerced;
  }
  return next ?? map;
}

// `["a", { name: "b", type: "integer" }]` -> `{ a: { type: "string" }, b: { type: "integer" } }`
function propertiesListToMap(list: unknown[]): JsonRecord {
  const map: JsonRecord = {};
  for (const entry of list) {
    let name = "";
    let schema: unknown = { type: "string" };
    if (typeof entry === "string") {
      name = entry.trim();
    } else if (isPlainObject(entry) && typeof entry.name === "string") {
      const { name: entryName, ...rest } = entry;
      name = (entryName as string).trim();
      schema = rest;
    }
    // defineProperty, so a `__proto__` name stays a plain property name.
    if (name) {
      Object.defineProperty(map, name, {
        value: schema,
        enumerable: true,
        writable: true,
        configurable: true,
      });
    }
  }
  return map;
}

function coerceProperties(value: unknown, options: ShapeOptions, depth: number): unknown {
  if (Array.isArray(value)) return coerceSchemaMap(propertiesListToMap(value), options, depth);
  return isPlainObject(value) ? coerceSchemaMap(value, options, depth) : value;
}

function coerceItems(value: unknown, options: ShapeOptions, depth: number): unknown {
  if (!Array.isArray(value)) return coerceSchemaPosition(value, options, false, depth);
  // Tuple validation: neither Gemini nor Codex can express positional items.
  const variants = value
    .map((entry) => (typeof entry === "string" ? schemaFromTypeName(entry, options) : entry))
    .filter(isPlainObject);
  if (variants.length === 0) return DROP;
  return coerceSchemaNode(selectMostInformative(variants), options, depth);
}

function coerceSchemaList(list: unknown[], options: ShapeOptions, depth: number): unknown[] {
  let changed = false;
  const next = list.map((entry) => {
    let coerced: unknown = entry;
    if (typeof entry === "string") coerced = schemaFromTypeName(entry, options);
    else if (isPlainObject(entry)) coerced = coerceSchemaNode(entry, options, depth);
    if (coerced !== entry) changed = true;
    return coerced;
  });
  return changed ? next : list;
}

function coerceEntry(key: string, value: unknown, options: ShapeOptions, depth: number): unknown {
  if (options.coerceContainsCounts && CONTAINS_COUNT_KEYWORDS.has(key)) {
    return coerceContainsCount(value);
  }
  if (DATA_KEYWORDS.has(key) || key.startsWith("x-")) return value;
  if (key === "properties") return coerceProperties(value, options, depth);
  if (key === "items") return coerceItems(value, options, depth);
  if (SCHEMA_MAP_KEYWORDS.has(key)) {
    return isPlainObject(value) ? coerceSchemaMap(value, options, depth) : value;
  }
  if (SCHEMA_LIST_KEYWORDS.has(key)) {
    return Array.isArray(value) ? coerceSchemaList(value, options, depth) : value;
  }
  if (SINGLE_SCHEMA_KEYWORDS.has(key)) return coerceSchemaPosition(value, options, false, depth);
  return value;
}

function coerceSchemaNode(node: JsonRecord, options: ShapeOptions, depth: number): JsonRecord {
  if (depth > MAX_DEPTH) return node;
  let next: JsonRecord | null = null;
  for (const [key, value] of Object.entries(node)) {
    const coerced =
      options.stripUniqueItems && key === "uniqueItems"
        ? DROP
        : coerceEntry(key, value, options, depth + 1);
    if (coerced === value) continue;
    next ??= { ...node };
    if (coerced === DROP) delete next[key];
    else next[key] = coerced;
  }
  return next ?? node;
}

/**
 * Coerce non-object schema shapes in a tool `parameters` schema. Returns the same reference
 * when the schema is already compatible.
 */
export function coerceSchemaValueShapes(
  schema: unknown,
  options: SchemaValueShapeOptions = {}
): unknown {
  if (!isPlainObject(schema)) return schema;
  return coerceSchemaNode(
    schema,
    {
      allowBooleanSchemas: options.allowBooleanSchemas ?? true,
      keepUnknownTypeNames: options.keepUnknownTypeNames ?? false,
      coerceContainsCounts: options.coerceContainsCounts ?? false,
      stripUniqueItems: options.stripUniqueItems ?? false,
    },
    0
  );
}
