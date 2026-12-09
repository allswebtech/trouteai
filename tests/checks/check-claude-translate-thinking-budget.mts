// Fitting a Claude thinking budget to the model output cap: edge cases that the earlier
// "shrink response room" / "return the bare model cap" behavior got wrong.
//   - A small max_tokens whose thinking is dropped keeps the caller's own max_tokens
//     (clamped to the model cap), not the full model ceiling.
//   - A large max_tokens with a low budget keeps the caller's output allowance instead of
//     collapsing it to the minimum response room.
// No network: the function is called directly. Every model id is a real catalog id only so
// the output-cap lookup resolves; no account, key or request is involved.
// Run from the repository root:
//   DATA_DIR=$(mktemp -d) npx tsx --tsconfig tsconfig.json tests/checks/check-claude-translate-thinking-budget.mts
import { fitThinkingToMaxTokens } from "../../open-sse/translator/request/openai-to-claude/thinkingBudget.ts";

const write = (line: string) => process.stdout.write(line + "\n");
for (const k of ["log", "info", "warn", "debug"] as const) console[k] = () => {};

let failed = 0;
const check = (name: string, ok: boolean, detail = "") => {
  if (!ok) failed++;
  write(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`);
};

// Caps used below (from the model catalog): claude-opus-4-7 = 128000, claude-sonnet-4-5 = 64000,
// claude-haiku-4-5 = no cap. Chosen only so capMaxOutputTokens resolves the same way the
// request path sees it.

// Happy path: the documented Opus worked example stays as specified.
{
  const r = fitThinkingToMaxTokens("claude-opus-4-7", 32000, { budget_tokens: 131072 });
  check(
    "opus happy path fits budget under the cap",
    r.maxTokens === 128000 && (r.thinking as any)?.budget_tokens === 96000,
    `maxTokens=${r.maxTokens} budget=${(r.thinking as any)?.budget_tokens}`
  );
}

// T181: a large caller max_tokens with a LOW budget keeps the caller's output allowance.
// Old behavior shrank response room to 1024 and recomputed the target, collapsing
// max_tokens to budget+1024 (here 2524) and throwing away the caller's 63500-token room.
{
  const r = fitThinkingToMaxTokens("claude-sonnet-4-5", 63500, { budget_tokens: 1500 });
  check(
    "low budget on a capped model keeps the caller's output room",
    r.maxTokens === 64000 && (r.thinking as any)?.budget_tokens === 1500,
    `maxTokens=${r.maxTokens} budget=${(r.thinking as any)?.budget_tokens}`
  );
  // Response room actually left for the answer must stay large, not collapse to the minimum.
  const room = r.maxTokens - Number((r.thinking as any)?.budget_tokens ?? 0);
  check("response room stays well above the 1024 minimum", room === 62500, `room=${room}`);
}

// T043: when the cap is too tight for any thinking, thinking is dropped and the caller's own
// max_tokens is kept (clamped to the cap). Old behavior returned the bare model cap, which
// raised a tiny request to the full ceiling.
{
  const r = fitThinkingToMaxTokens("claude-sonnet-4-5", 256, { budget_tokens: 500 });
  check(
    "dropped thinking keeps the small caller max_tokens, not the model cap",
    r.thinking === undefined && r.maxTokens === 256,
    `maxTokens=${r.maxTokens} thinking=${JSON.stringify(r.thinking)}`
  );
}

// A caller cap above the model ceiling is still clamped to the ceiling when thinking is dropped.
{
  const r = fitThinkingToMaxTokens("claude-sonnet-4-5", 200000, { budget_tokens: 200 });
  check(
    "dropped thinking clamps an over-cap caller max_tokens to the model ceiling",
    r.thinking === undefined && r.maxTokens === 64000,
    `maxTokens=${r.maxTokens}`
  );
}

// No budget: max_tokens is just clamped to the model ceiling, thinking passed through.
{
  const r = fitThinkingToMaxTokens("claude-sonnet-4-5", 100000, undefined);
  check(
    "no thinking clamps max_tokens to the model ceiling",
    r.maxTokens === 64000 && r.thinking === undefined,
    `maxTokens=${r.maxTokens}`
  );
}

// No model cap (model absent from the catalog): the caller's intent is preserved unbounded.
{
  const fit = fitThinkingToMaxTokens("claude-haiku-4-5", 2000, { budget_tokens: 131072 });
  check(
    "no-cap model keeps caller room plus the full budget",
    fit.maxTokens === 133072 && (fit.thinking as any)?.budget_tokens === 131072,
    `maxTokens=${fit.maxTokens} budget=${(fit.thinking as any)?.budget_tokens}`
  );
  const drop = fitThinkingToMaxTokens("claude-haiku-4-5", 500, { budget_tokens: 0 });
  check(
    "no-cap model with a zero budget keeps the caller max_tokens and passes thinking through",
    drop.maxTokens === 500 && (drop.thinking as any)?.budget_tokens === 0,
    `maxTokens=${drop.maxTokens} thinking=${JSON.stringify(drop.thinking)}`
  );
}

write(failed ? `\n${failed} FAILED` : "\nall passed");
process.exit(failed ? 1 : 0);
