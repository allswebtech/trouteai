// Normalize a tool call's `function.arguments` into the one shape every strict
// OpenAI-compatible upstream accepts: a valid JSON string.
//
// Contract:
//   - a valid JSON string that holds an object is returned byte-for-byte (no re-serialization);
//   - a plain object value is serialized once;
//   - undefined / null / "", a value that is not an object (number, boolean, array, a JSON
//     string of one) and any unparseable or unserializable value collapse to "{}".
//
// Why: some clients replay a zero-argument call with the field missing, null or "",
// and some replay a raw streamed fragment that is not valid JSON. Strict upstreams
// reject the whole request with a 400 ("arguments must be valid JSON", or "must be an
// object" for 0, true or [..]). The call has already run, so repairing an unusable
// payload only loses cosmetic history.
export function coerceToolCallArguments(value: unknown): string {
  if (value === undefined || value === null || value === "") return "{}";
  if (typeof value !== "string") {
    if (!isArgumentsObject(value)) return "{}";
    try {
      const serialized = JSON.stringify(value);
      return typeof serialized === "string" ? serialized : "{}";
    } catch {
      return "{}";
    }
  }
  try {
    return isArgumentsObject(JSON.parse(value)) ? value : "{}";
  } catch {
    return "{}";
  }
}

function isArgumentsObject(value: unknown): boolean {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** A 400 admission error with the caller's message and error type. */
export function createToolHistoryError(message: string, errorType: string) {
  return Object.assign(new Error(message), { statusCode: 400, errorType });
}

/**
 * Strict tool-history mode only: a valid JSON string keeps its exact bytes (scalars and arrays
 * too), a serializable non-string is encoded once, and missing / null / "" become "{}" (a
 * zero-argument call). Malformed or unserializable arguments are refused, never rewritten as an
 * empty argument set.
 */
export function coerceHistoricalToolCallArguments(value: unknown, _callId: string): string {
  if (value === undefined || value === null || value === "") return "{}";
  try {
    if (typeof value !== "string") {
      const serialized = JSON.stringify(value);
      if (typeof serialized === "string") return serialized;
      throw new Error("Arguments are not serializable");
    }
    JSON.parse(value);
    return value;
  } catch {
    throw createToolHistoryError(
      "Historical tool call has malformed arguments",
      "invalid_tool_call_arguments"
    );
  }
}
