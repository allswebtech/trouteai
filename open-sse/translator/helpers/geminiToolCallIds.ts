/**
 * Pairs Gemini `functionResponse` parts with the `functionCall` they answer.
 *
 * Gemini carries an `id` on either part only when the client set one, and our own Gemini-format
 * answers never emit one, so tool loops through the Gemini endpoints usually arrive without
 * ids. A call without an id gets a generated one; answering it by function *name* would point
 * the tool message at a call id that does not exist, and the tool-call clean-up downstream
 * would then replace the real output with an empty result. So a response without an id takes
 * the oldest still-open call with the same function name, in order, since one function can be
 * called several times.
 *
 * Pairing is scoped to one round of calls: once a non-model content (the user's reply, the
 * tool responses) has come in, the next content that makes calls starts a new round, so a call
 * left unanswered earlier cannot take a response meant for a later call to the same function.
 *
 * Generated ids come from the call's position (`newId` is called in order), never from the
 * clock or a random number, so the same history always translates to the same bytes and the
 * upstream prompt cache keeps working across turns. A generated id skips every id the client
 * set on a call or a response anywhere in `contents`, so two calls never share one id.
 *
 * `prefix` is the start of the generated ids; a function instead gives each generated id itself
 * (createStableGeminiCallIdFactory).
 */
export function createGeminiToolCallIdPairing(
  prefix: string | (() => string),
  contents?: unknown
) {
  const openCalls = new Map<string, Array<{ id: string; generated: boolean }>>();
  const nextGeneratedId =
    typeof prefix === "function" ? prefix : createStableGeminiCallIdFactory(contents, prefix);
  let roundEnded = false;

  return {
    /** Call once per Gemini `content`, before its parts. */
    beginContent(content: { role?: unknown; parts?: unknown } | null | undefined): void {
      const madeCalls =
        Array.isArray(content?.parts) &&
        content.parts.some((part) => Boolean((part as { functionCall?: unknown })?.functionCall));
      if (madeCalls && roundEnded) openCalls.clear();
      if (madeCalls) roundEnded = false;
      else if (content?.role !== "model") roundEnded = true;
    },

    /** Id for a `functionCall` part: its own id, or a generated one. */
    callId(call: { id?: unknown; name?: unknown }): string {
      const generated = !(typeof call.id === "string" && call.id);
      const id = generated ? nextGeneratedId() : (call.id as string);
      const name = typeof call.name === "string" ? call.name : "";
      const open = openCalls.get(name) ?? [];
      open.push({ id, generated });
      openCalls.set(name, open);
      return id;
    },

    /** `tool_call_id` for a `functionResponse` part. */
    responseId(response: { id?: unknown; name?: unknown }): string {
      const name = typeof response.name === "string" ? response.name : "";
      const open = openCalls.get(name) ?? [];
      if (typeof response.id === "string" && response.id) {
        const index = open.findIndex((call) => call.id === response.id);
        if (index !== -1) open.splice(index, 1);
        return response.id;
      }
      // An id the client chose is answered by a response carrying that id, so an id-less
      // response takes the oldest call whose id was generated here.
      const index = open.findIndex((call) => call.generated);
      if (index === -1) return open.shift()?.id ?? name;
      return open.splice(index, 1)[0].id;
    },
  };
}

export type GeminiToolCallIdPairing = ReturnType<typeof createGeminiToolCallIdPairing>;

/**
 * Ids for the `functionCall` parts that carry none: `call_gemini_0`, `call_gemini_1`, ... by
 * position, so the same history always translates to the same bytes. Every id the client set
 * on a call or a response anywhere in `contents` is skipped, so two calls never share one id.
 */
export function createStableGeminiCallIdFactory(
  contents: unknown,
  prefix = "call_gemini_"
): () => string {
  const clientIds = clientToolCallIds(contents);
  let seq = 0;
  return () => {
    let id = `${prefix}${seq++}`;
    // Ends: each client id is skipped at most once.
    while (clientIds.has(id)) id = `${prefix}${seq++}`;
    return id;
  };
}

/** Every non-empty string id on a `functionCall` or `functionResponse` part of `contents`. */
function clientToolCallIds(contents: unknown): Set<string> {
  const ids = new Set<string>();
  if (!Array.isArray(contents)) return ids;
  for (const content of contents) {
    const parts = (content as { parts?: unknown } | null)?.parts;
    if (!Array.isArray(parts)) continue;
    for (const part of parts) {
      if (!part || typeof part !== "object") continue;
      const record = part as {
        functionCall?: { id?: unknown };
        functionResponse?: { id?: unknown };
      };
      for (const id of [record.functionCall?.id, record.functionResponse?.id]) {
        if (typeof id === "string" && id) ids.add(id);
      }
    }
  }
  return ids;
}
