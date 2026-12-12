// The shape one conversation turn is drawn in: text, a tool call, a tool result, or a turn whose
// content is still being recorded.
export type NormalizedBlock =
  | { type: "text"; text: string }
  | { type: "tool_use"; id: string; name: string; input: unknown }
  | { type: "tool_result"; tool_use_id: string; content: unknown }
  // A turn that exists but whose text is not recorded yet (the request is still running);
  // different from a real empty reply.
  | { type: "pending" };

export interface NormalizedTurn {
  role: "system" | "user" | "assistant" | "tool";
  blocks: NormalizedBlock[];
  /** The call log row that produced this turn, when the caller has one. */
  sourceCallLogId?: string;
  /** ISO time of that call log row. */
  timestamp?: string;
}
