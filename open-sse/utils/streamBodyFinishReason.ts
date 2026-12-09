/**
 * The finish reason of the answer body a stream assembles for onComplete (call log, semantic
 * cache, reasoning cache). It used to be "tool_calls" or "stop" only, so an answer cut by the
 * output limit ("length") or blocked ("content_filter") looked complete, and the cache stored it.
 * Now the upstream's own terminal reason is kept when it says the turn did not end normally; a
 * normal end keeps the old rule (tool calls -> "tool_calls", else "stop").
 */

// Reasons that mean the turn ended normally, in the OpenAI and the Claude spelling.
const NORMAL_FINISH_REASONS: ReadonlySet<string> = new Set([
  "stop",
  "tool_calls",
  "function_call",
  "end_turn",
  "stop_sequence",
  "tool_use",
]);

function isAbnormalFinishReason(reason: unknown): reason is string {
  return typeof reason === "string" && reason.length > 0 && !NORMAL_FINISH_REASONS.has(reason);
}

/**
 * The finish_reason for the assembled body: the upstream's abnormal reason, else the old rule.
 * `rawReason` is the reason the upstream's own Chat chunks carried, for a translate path whose
 * translator passes such chunks through without recording it (Kiro's OpenAI answer).
 */
export function streamBodyFinishReason(
  upstreamReason: unknown,
  hasToolCalls: boolean,
  rawReason?: unknown
): string {
  if (isAbnormalFinishReason(upstreamReason)) return upstreamReason;
  if (isAbnormalFinishReason(rawReason)) return rawReason;
  return hasToolCalls ? "tool_calls" : "stop";
}

/**
 * Fold the finish reasons of one Chat chunk into the one kept so far: the first abnormal reason
 * stays (a later "stop" of another choice must not hide a cut), otherwise the latest reason.
 */
export function noteChunkFinishReason(kept: string | null, choices: unknown): string | null {
  if (!Array.isArray(choices)) return kept;
  let next = kept;
  for (const choice of choices) {
    const reason = (choice as { finish_reason?: unknown } | null)?.finish_reason;
    if (typeof reason !== "string" || reason.length === 0) continue;
    if (isAbnormalFinishReason(next)) return next;
    next = reason;
  }
  return next;
}
