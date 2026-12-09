type ToolRecord = Record<string, unknown>;

function isPlainObject(value: unknown): value is ToolRecord {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

/**
 * The record that holds an OpenAI tool's definition (name, description, schema). Tools arrive in
 * three wrapped shapes:
 *   (a) spec function:     { type: "function", function: { name, ... } }
 *   (b) bare function:     { function: { name, ... } }   (no parent `type`)
 *   (c) Chat custom tool:  { type: "custom", custom: { name, description, format? } }
 * `function` is unwrapped whenever present, whatever the parent `type`. A custom wrapper is
 * unwrapped only when `custom` is an object: a Claude-format tool that only declares
 * `type: "custom"` with its fields at the top level has no `custom` key and is returned as is.
 * Reading the name off a wrapper finds none, and the tool was silently dropped.
 */
export function unwrapOpenAIToolDefinition(tool: ToolRecord): ToolRecord {
  const source = tool.type === "custom" && isPlainObject(tool.custom) ? tool.custom : tool;
  return (isPlainObject(source.function) ? source.function : source) as ToolRecord;
}
