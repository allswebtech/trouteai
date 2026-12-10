// Pure, stateless helper: build a Map<toolName, parametersSchema> from a request body's
// `tools[]` (Chat Completions `{type:"function",function:{name,parameters}}` shape, Responses
// API `{type:"function",name,parameters}` shape, or Claude `{name,input_schema}` shape). Used to
// thread each tool's JSON Schema into response-side normalization (stripEmptyOptionalToolArgs)
// so it can be schema-aware instead of allowlist-only. No stream state, no host import.

type JsonRecord = Record<string, unknown>;

/**
 * What the Gemini answer path needs beyond the client schemas (getGeminiToolDeclarations):
 * tools declared without a parameter schema, and the function declarations of a body that is
 * already in Gemini shape (the schemas as sent upstream, by the name sent upstream). Kept beside
 * the map, not in it, so stripEmptyOptionalToolArgs never sees an empty or cleaned schema.
 */
export interface GeminiToolDeclarations {
  withoutSchema: Set<string>;
  sent: Map<string, JsonRecord>;
}

const geminiDeclarations = new WeakMap<Map<string, JsonRecord>, GeminiToolDeclarations>();

function asRecord(value: unknown): JsonRecord | null {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as JsonRecord) : null;
}

/** Gemini `{functionDeclarations:[{name,parameters}]}` entries, top level or wrapped in `request`. */
function collectSentDeclarations(record: JsonRecord, sent: Map<string, JsonRecord>): void {
  const lists = [record.tools, asRecord(record.request)?.tools];
  for (const list of lists) {
    if (!Array.isArray(list)) continue;
    for (const tool of list) {
      const declarations = asRecord(tool)?.functionDeclarations;
      if (!Array.isArray(declarations)) continue;
      for (const declaration of declarations) {
        const item = asRecord(declaration);
        const name = typeof item?.name === "string" ? item.name.trim() : "";
        const schema = asRecord(item?.parameters ?? item?.parametersJsonSchema);
        if (name && schema && !sent.has(name)) sent.set(name, schema);
      }
    }
  }
}

export function extractToolSchemaMap(body: unknown): Map<string, JsonRecord> | null {
  const record = asRecord(body);
  if (!record) return null;
  const tools = record.tools;

  const map = new Map<string, JsonRecord>();
  const withoutSchema = new Set<string>();
  if (Array.isArray(tools)) {
    for (const tool of tools) {
      const item = asRecord(tool);
      if (!item) continue;
      const fn = asRecord(item.function);
      const name = (
        typeof fn?.name === "string" ? fn.name : typeof item.name === "string" ? item.name : ""
      ).trim();
      if (!name) continue;
      // Claude-format tools (a Claude client) declare theirs as `input_schema`.
      const schema = asRecord(fn?.parameters ?? item.parameters ?? item.input_schema);
      if (schema) map.set(name, schema);
      else withoutSchema.add(name);
    }
  }
  const sent = new Map<string, JsonRecord>();
  collectSentDeclarations(record, sent);

  if (withoutSchema.size > 0 || sent.size > 0) {
    geminiDeclarations.set(map, { withoutSchema, sent });
    return map;
  }
  return map.size > 0 ? map : null;
}

/** The Gemini-only declarations recorded for a map made by extractToolSchemaMap, if any. */
export function getGeminiToolDeclarations(
  map: Map<string, JsonRecord> | null | undefined
): GeminiToolDeclarations | null {
  return map ? (geminiDeclarations.get(map) ?? null) : null;
}
