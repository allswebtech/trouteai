// Function-tool `strict` across the OpenAI wire formats. The same omitted field means different
// things per format:
// - Chat Completions (and Claude): omitted `strict` is non-strict; optional properties stay
//   optional.
// - Responses: omitted `strict` lets the API strict-normalize the schema, so every property
//   becomes required and the model has to invent values for optional ones (`"id": ""`). An
//   explicit `false` or `null` opts out.
// A request routed through TRouteAI must behave as if the client called the target directly
// with its own format's meaning.

type ToolLike = Record<string, unknown> | null | undefined;

// The values a client may declare. LangChain sends `null` to opt out of strict mode.
function isDeclaredStrict(value: unknown): value is boolean | null {
  return typeof value === "boolean" || value === null;
}

function hasOwn(obj: unknown, key: string): obj is Record<string, unknown> {
  return (
    !!obj &&
    typeof obj === "object" &&
    !Array.isArray(obj) &&
    Object.prototype.hasOwnProperty.call(obj, key)
  );
}

/**
 * The declared `strict` of a flat Responses tool or a nested Chat tool (`tool.function.strict`);
 * the top-level value wins. `undefined` when none (or something other than a boolean or null)
 * was declared.
 */
export function readToolStrict(tool: unknown): boolean | null | undefined {
  if (hasOwn(tool, "strict") && isDeclaredStrict(tool.strict)) return tool.strict;
  const fn = hasOwn(tool, "function") ? tool.function : undefined;
  if (hasOwn(fn, "strict") && isDeclaredStrict(fn.strict)) return fn.strict;
  return undefined;
}

/** Chat -> Responses: an omitted (or null) Chat `strict` is non-strict, spelled `false` there. */
export function chatStrictForResponses(fn: ToolLike): boolean {
  return typeof fn?.strict === "boolean" ? fn.strict : false;
}

/**
 * Responses or Claude -> Chat: only a boolean carries over (spread into the `function` object).
 * Null and omitted both mean non-strict on Chat, so the field is left out rather than sending
 * `null` to Chat providers.
 */
export function chatStrictFrom(tool: ToolLike): { strict?: boolean } {
  return typeof tool?.strict === "boolean" ? { strict: tool.strict } : {};
}

/** Put back a strict value read with readToolStrict() after a tool is rebuilt. */
export function restoreToolStrict<T extends Record<string, unknown>>(
  tool: T,
  strict: boolean | null | undefined
): T {
  if (strict !== undefined) (tool as Record<string, unknown>).strict = strict;
  return tool;
}
