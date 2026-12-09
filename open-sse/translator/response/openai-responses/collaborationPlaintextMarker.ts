// Codex's multi-agent tools normally treat a collaboration function_call's arguments as backend
// ciphertext. An empty `encrypted_function_args` list is the protocol's explicit "delivered as
// plaintext" marker; without it Codex cannot read the arguments a non-OpenAI upstream wrote.

const PLAINTEXT_COLLABORATION_CALLS = new Set(["spawn_agent", "send_message", "followup_task"]);

/**
 * `{ encrypted_function_args: [] }` when `namespace` / `name` name a collaboration call Codex
 * expects as plaintext, otherwise an empty object: safe to spread onto any function_call item.
 */
export function plaintextCollaborationFields(
  namespace: unknown,
  name: unknown
): Record<string, unknown> {
  return namespace === "collaboration" &&
    typeof name === "string" &&
    PLAINTEXT_COLLABORATION_CALLS.has(name)
    ? { encrypted_function_args: [] }
    : {};
}
