// Defensive shims for tool calls whose strict-schema fields can be malformed
// by upstream models (e.g. MiMo emitting empty objects/strings instead of
// arrays for Capy's submit_pr_review).
//
// Applied on the assembled OpenAI tool-call arguments after streaming, just
// before they are re-emitted as a single Claude input_json_delta.
//
// To add a new shim: register a (input) => input transformer in TOOL_SHIMS
// keyed by the tool name. The transformer must accept arbitrary input and
// return a JSON-safe value.

type ShimFn = (input: unknown) => unknown;

function coerceToArray(v: unknown): unknown[] {
  if (Array.isArray(v)) return v;
  if (v == null) return [];
  if (typeof v === "string") {
    if (v === "") return [];
    try {
      const parsed = JSON.parse(v);
      return Array.isArray(parsed) ? parsed : [];
    } catch {
      return [];
    }
  }
  // Plain object or other non-array → empty
  return [];
}

// Claude Code's Read tool caps `limit` at 2000 lines per call. Non-Anthropic models
// (GPT-5.5, DeepSeek …) occasionally emit absurd values (e.g. `limit: 25999999999999999`)
// that Claude Code rejects, causing a retry loop that wastes tokens. Clamp here.
const READ_MAX_LIMIT = 2000;

// `pages` is only meaningful for PDFs and only as `"N"` or `"N-M"` (1-based).
// Reference: claude-code-tools docs +.
function isValidPdfPagesArg(filePath: unknown, pages: unknown): boolean {
  return (
    typeof filePath === "string" &&
    filePath.toLowerCase().endsWith(".pdf") &&
    typeof pages === "string" &&
    /^\d+(?:-\d+)?$/.test(pages)
  );
}

// Some models name the Read path `path` or `filePath`; Claude Code requires `file_path`. Only
// used when `file_path` is missing or empty.
function sanitizeFilePathArg(args: Record<string, unknown>): void {
  if (typeof args.file_path === "string" && args.file_path) return;
  const alias = [args.path, args.filePath].find((v) => typeof v === "string" && v);
  if (!alias) return;
  args.file_path = alias;
  if (typeof args.path === "string") delete args.path;
  if (typeof args.filePath === "string") delete args.filePath;
}

function sanitizeReadArgs(args: Record<string, unknown>): void {
  sanitizeFilePathArg(args);
  // Coerce numeric-string limit/offset (some non-Anthropic models stringify everything).
  if (typeof args.limit === "string" && /^\d+$/.test(args.limit)) {
    args.limit = Number(args.limit);
  }
  if (typeof args.offset === "string" && /^-?\d+$/.test(args.offset)) {
    args.offset = Number(args.offset);
  }

  if (typeof args.limit === "number") {
    // Read into a local: assigning back to `args.limit` (declared `unknown`) resets the
    // `typeof` narrowing, so the second comparison would no longer see a number. The two
    // branches are mutually exclusive (READ_MAX_LIMIT is 2000), so testing the original
    // value keeps the behavior identical.
    const limit = args.limit;
    if (limit > READ_MAX_LIMIT) args.limit = READ_MAX_LIMIT;
    if (limit < 1) delete args.limit;
  }
  if (typeof args.offset === "number" && args.offset < 0) args.offset = 0;

  if ("pages" in args && !isValidPdfPagesArg(args.file_path, args.pages)) {
    delete args.pages;
  }
}

const TOOL_SHIMS: Record<string, ShimFn> = {
  // Claude Code Read rejects bad params and retries — wasting tokens with non-Anthropic
  // models that emit oversized limits, negative offsets, stringified numbers, or stray
  // `pages` on non-PDF files. Buffer and emit one cleaned JSON delta so the client never
  // sees the bad fields. See `sanitizeReadArgs` for the per-field rules.
  Read: (input) => {
    if (typeof input !== "object" || input === null || Array.isArray(input)) return input;
    const patched = { ...(input as Record<string, unknown>) };
    sanitizeReadArgs(patched);
    return patched;
  },
  submit_pr_review: (input) => {
    if (typeof input !== "object" || input === null || Array.isArray(input)) return input;
    const patched = { ...(input as Record<string, unknown>) };
    for (const key of ["functionalChanges", "findings"]) {
      patched[key] = coerceToArray(patched[key]);
    }
    return patched;
  },
};

type ToolSchema = Record<string, unknown>;

const asRecord = (v: unknown): Record<string, unknown> | null =>
  v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : null;

function declaredTypes(schema: unknown): string[] {
  const type = asRecord(schema)?.type;
  if (typeof type === "string") return [type];
  return Array.isArray(type) ? type.filter((t): t is string => typeof t === "string") : [];
}

// True when the schema declares a property that a model may send as a JSON string.
function declaresStructuredProperty(schema: ToolSchema | undefined | null): boolean {
  const props = asRecord(schema?.properties);
  if (!props) return false;
  return Object.values(props).some((p) => {
    const types = declaredTypes(p);
    return !types.includes("string") && (types.includes("array") || types.includes("object"));
  });
}

// Decode a string only when the schema says array/object (and never string) and the text
// parses to that type; undefined means "leave the string as it is".
function decodeStructuredString(value: string, types: string[]): unknown {
  const wantArray = types.includes("array");
  const wantObject = types.includes("object");
  if (types.includes("string") || !(wantArray || wantObject)) return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(value);
  } catch {
    return undefined;
  }
  return (Array.isArray(parsed) ? wantArray : asRecord(parsed) !== null && wantObject)
    ? parsed
    : undefined;
}

// Repair one value against its schema; anything else comes back unchanged. The walk follows
// the schema (properties, items), so its depth is the schema's, not the model's.
function repairValue(value: unknown, schema: unknown, changed: { v: boolean }): unknown {
  if (typeof value === "string") {
    const parsed = decodeStructuredString(value, declaredTypes(schema));
    if (parsed === undefined) return value;
    changed.v = true;
    return repairValue(parsed, schema, changed);
  }
  if (Array.isArray(value)) {
    const items = asRecord(asRecord(schema)?.items);
    return items ? value.map((v) => repairValue(v, items, changed)) : value;
  }
  const obj = asRecord(value);
  const props = asRecord(asRecord(schema)?.properties);
  if (!obj || !props) return value;
  const out: Record<string, unknown> = { ...obj };
  for (const key of Object.keys(props)) {
    // Assigning "__proto__" would change the object's prototype instead of a property.
    if (key === "__proto__") continue;
    if (Object.prototype.hasOwnProperty.call(out, key)) {
      out[key] = repairValue(out[key], props[key], changed);
    }
  }
  return out;
}

/**
 * Repair tool arguments that a model sent as JSON in a string (`"tags":"[\"a\"]"`), which strict
 * clients reject. A whole-arguments string is unwrapped once; then a value is decoded only where
 * the declared schema says array or object (never string). Returns `raw` byte for byte when
 * there is no schema, nothing to repair, or any doubt.
 */
export function repairToolArguments(raw: string, schema?: ToolSchema | null): string {
  if (!schema || !raw) return raw;
  const changed = { v: false };
  let value: unknown;
  try {
    value = JSON.parse(raw);
    if (typeof value === "string") {
      value = JSON.parse(value);
      if (asRecord(value) === null) return raw;
      changed.v = true;
    }
  } catch {
    return raw;
  }
  const repaired = repairValue(value, schema, changed);
  return changed.v ? JSON.stringify(repaired) : raw;
}

/** The declared parameters schema of a tool, from the map the stream state carries. */
export function findToolCallSchema(
  name: string | undefined | null,
  schemas: Map<string, ToolSchema> | null | undefined
): ToolSchema | undefined {
  if (!name || !(schemas instanceof Map)) return undefined;
  return schemas.get(name);
}

/** True for a registered shim, or when `schema` declares array/object parameters to repair. */
export function hasToolCallShim(
  name: string | undefined | null,
  schema?: ToolSchema | null
): boolean {
  return (
    (typeof name === "string" && Object.prototype.hasOwnProperty.call(TOOL_SHIMS, name)) ||
    declaresStructuredProperty(schema)
  );
}

/**
 * Apply the registered shim for a tool call's raw assembled arguments string.
 * Returns a stringified JSON value safe to emit as input_json_delta.partial_json.
 * If the buffer is unparseable, returns the empty-object JSON `{}` after applying
 * the shim with `{}` as input (so required arrays still get injected).
 */
export function applyToolCallShimToBuffer(
  name: string,
  raw: string,
  schema?: ToolSchema | null
): string {
  const shim = Object.prototype.hasOwnProperty.call(TOOL_SHIMS, name) ? TOOL_SHIMS[name] : null;
  // An empty buffer is a call without arguments: it must still be a JSON object, never "".
  if (!shim) return raw ? repairToolArguments(raw, schema) : "{}";
  raw = repairToolArguments(raw, schema);

  let parsed: unknown;
  try {
    parsed = raw && raw.length > 0 ? JSON.parse(raw) : {};
  } catch {
    parsed = {};
  }

  const patched = shim(parsed);
  return JSON.stringify(patched);
}

// Exposed for unit tests only.
export const __test = { coerceToArray, TOOL_SHIMS };
