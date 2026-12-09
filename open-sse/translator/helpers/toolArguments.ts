// Normalize a tool call's `function.arguments` into the one shape every strict
// OpenAI-compatible upstream accepts: a valid JSON string.
//
// Contract:
//   - a valid JSON string is returned byte-for-byte (no re-serialization);
//   - a non-string value (object, array, number) is serialized once;
//   - undefined / null / "" and any unparseable or unserializable value collapse to "{}".
//
// Why: some clients replay a zero-argument call with the field missing, null or "",
// and some replay a raw streamed fragment that is not valid JSON. Strict upstreams
// reject the whole request with a 400 ("arguments must be valid JSON"). The call has
// already run, so repairing an unparseable payload only loses cosmetic history.
export function coerceToolCallArguments(value: unknown): string {
  if (value === undefined || value === null || value === "") return "{}";
  if (typeof value !== "string") {
    try {
      const serialized = JSON.stringify(value);
      return typeof serialized === "string" ? serialized : "{}";
    } catch {
      return "{}";
    }
  }
  try {
    JSON.parse(value);
    return value;
  } catch {
    return "{}";
  }
}
