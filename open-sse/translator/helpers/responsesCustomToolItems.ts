// Non-streaming Responses answers: a custom/freeform tool (Codex's apply_patch, a forced custom
// tool_choice) travels to a Chat upstream as a function with an { input: string } schema. The
// streaming translator turns its call back into a `custom_tool_call` item; this does the same
// for a whole non-streaming `output` array, in place.

/**
 * Turn each `function_call` item whose wire name is a declared custom tool into a
 * `custom_tool_call` carrying the raw `input` string. Run it before the namespace identity is
 * restored, because `customToolNames` holds wire names.
 */
export function restoreCustomToolCallItems(
  output: unknown,
  customToolNames: ReadonlySet<string> | null | undefined
): void {
  if (!customToolNames || customToolNames.size === 0 || !Array.isArray(output)) return;
  for (const value of output) {
    if (!value || typeof value !== "object") continue;
    const item = value as Record<string, unknown>;
    if (item.type !== "function_call" || typeof item.name !== "string") continue;
    if (!customToolNames.has(item.name)) continue;

    let rawInput: unknown = item.arguments;
    if (typeof item.arguments === "string") {
      try {
        const parsed = JSON.parse(item.arguments);
        if (parsed && typeof parsed.input === "string") rawInput = parsed.input;
      } catch {
        // Non-JSON arguments are already the best raw input there is.
      }
    } else if (
      item.arguments &&
      typeof item.arguments === "object" &&
      typeof (item.arguments as Record<string, unknown>).input === "string"
    ) {
      rawInput = (item.arguments as Record<string, unknown>).input;
    }

    item.type = "custom_tool_call";
    item.input = typeof rawInput === "string" ? rawInput : JSON.stringify(rawInput ?? "");
    item.status ??= "completed";
    delete item.arguments;
  }
}
