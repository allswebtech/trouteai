/**
 * Claude Messages clients on Kiro take the direct path: one translator from the Claude request
 * to Kiro's (translator/request/claude-to-kiro.ts) and one from Kiro's event stream to Anthropic
 * events (translator/response/kiro-to-claude.ts), with no OpenAI step in between.
 *
 * `TROUTEAI_KIRO_CLAUDE_DIRECT=0` (or `false`, `off`, `no`) goes back to the path through the
 * OpenAI format exactly as it was, without a code change. Read on every request, so a restart
 * with another value is all a rollback needs.
 */
export function kiroClaudeDirectEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  const value = String(env.TROUTEAI_KIRO_CLAUDE_DIRECT ?? "")
    .trim()
    .toLowerCase();
  return !["0", "false", "off", "no"].includes(value);
}
