/**
 * The fields of one conversation item, besides role and content, that change what a tool
 * conversation means: the calls an assistant made, the call a tool result answers, and the
 * Responses `function_call` / `function_call_output` items, which carry no role or content at
 * all. A cache key built from role and content alone gives two different tool conversations the
 * same key. A plain message has none of these fields, so its part of the key does not change.
 */
const TOOL_FIELDS = [
  "tool_calls",
  "function_call",
  "tool_call_id",
  "call_id",
  "name",
  "arguments",
  "output",
] as const;

export function conversationSignatureFields(item: unknown): Record<string, unknown> {
  if (!item || typeof item !== "object" || Array.isArray(item)) return {};
  const record = item as Record<string, unknown>;
  const fields: Record<string, unknown> = {};
  for (const key of TOOL_FIELDS) {
    if (record[key] !== undefined) fields[key] = record[key];
  }
  // Responses message items and plain Chat messages keep their existing keys.
  if (typeof record.type === "string" && record.type !== "message") {
    fields.type = record.type;
  }
  return fields;
}
