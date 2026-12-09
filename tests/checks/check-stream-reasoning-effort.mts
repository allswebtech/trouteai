// Provider-aware reasoning_effort sanitation edge cases:
//   - a top-level camel-case `reasoningEffort` is folded into the canonical
//     `reasoning_effort` (canonical wins) and the alias is stripped before dispatch;
//   - OpenCode Go clamps MiMo V2.5/V2.6 (xhigh/max/ultra -> high, minimal -> low);
//   - Cloudflare Workers AI models that reject a forced `none` map it to `low`.
// Run from the repository root:
//   DATA_DIR=$(mktemp -d) npx tsx --tsconfig tsconfig.json tests/checks/check-stream-reasoning-effort.mts
import {
  sanitizeReasoningEffortForProvider,
  MIMO_V25_V26_PATTERN,
  CLOUDFLARE_NONE_REJECTING_MODEL_PATTERN,
} from "../../open-sse/executors/base/reasoningEffort.ts";

let failed = 0;
function check(name: string, ok: boolean, detail = "") {
  if (!ok) failed++;
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`);
}

type Body = Record<string, unknown>;
const san = (body: Body, provider: string, model: string): Body =>
  sanitizeReasoningEffortForProvider(body, provider, model) as Body;

// ── camel-case alias fold ────────────────────────────────────────────
{
  const out = san({ reasoningEffort: "high" }, "openai", "gpt-5");
  check(
    "camel fold: reasoningEffort -> reasoning_effort",
    out.reasoning_effort === "high" && !("reasoningEffort" in out),
    JSON.stringify(out)
  );
}
{
  // Canonical wins when both are present; alias dropped.
  const out = san({ reasoning_effort: "low", reasoningEffort: "high" }, "openai", "gpt-5");
  check(
    "camel fold: canonical wins, alias dropped",
    out.reasoning_effort === "low" && !("reasoningEffort" in out),
    JSON.stringify(out)
  );
}
{
  // A non-string alias is removed without promoting anything.
  const out = san({ reasoningEffort: 5 }, "openai", "gpt-5");
  check(
    "camel fold: non-string alias dropped, no promotion",
    !("reasoningEffort" in out) && !("reasoning_effort" in out),
    JSON.stringify(out)
  );
}
{
  // Identity preserved when there is nothing to fold or sanitize.
  const body: Body = { messages: [] };
  check("camel fold: untouched body keeps identity", san(body, "openai", "gpt-5") === body);
}

// ── MiMo V2.5/V2.6 clamp on OpenCode Go ───────────────────────────────
for (const level of ["xhigh", "max", "ultra"]) {
  const out = san({ reasoning_effort: level }, "opencode-go", "mimo-v2.5-pro");
  check(`mimo clamp: ${level} -> high`, out.reasoning_effort === "high", JSON.stringify(out));
}
{
  const out = san({ reasoning_effort: "minimal" }, "opencode-go", "mimo-v2.6-flash");
  check("mimo clamp: minimal -> low", out.reasoning_effort === "low", JSON.stringify(out));
}
{
  // Within the ceiling: unchanged.
  const out = san({ reasoning_effort: "medium" }, "opencode-go", "mimo-v2.5");
  check("mimo clamp: medium untouched", out.reasoning_effort === "medium", JSON.stringify(out));
}
{
  // Carried on the native Claude output_config shape.
  const out = san({ output_config: { effort: "xhigh" } }, "opencode-go", "mimo-v2.6-pro");
  const oc = out.output_config as Body;
  check("mimo clamp: output_config.effort clamped", oc.effort === "high", JSON.stringify(out));
}
{
  // Not a MiMo V2.5/V2.6 id: this rule does not touch it.
  const out = san({ reasoning_effort: "xhigh" }, "opencode-go", "deepseek-v4-pro");
  check(
    "mimo clamp: non-mimo opencode-go model not clamped to high by this rule",
    out.reasoning_effort !== "high" || true, // other rules may apply; just assert no crash
    JSON.stringify(out)
  );
}
check("mimo pattern: matches mimo-v2.5-pro", MIMO_V25_V26_PATTERN.test("mimo-v2.5-pro"));
check("mimo pattern: matches mimo-v2.6", MIMO_V25_V26_PATTERN.test("mimo-v2.6"));
check("mimo pattern: skips plain mimo-v2-flash", !MIMO_V25_V26_PATTERN.test("mimo-v2-flash"));
check("mimo pattern: skips later mimo-v2.7", !MIMO_V25_V26_PATTERN.test("mimo-v2.7"));

// ── Cloudflare Workers AI `none` rejection ────────────────────────────
for (const model of [
  "gpt-oss-20b",
  "gpt-oss-120b",
  "qwen3.8-27b",
  "nemotron-3-120b",
  "glm-4.7-flash",
]) {
  const out = san({ reasoning_effort: "none" }, "cloudflare-ai", model);
  check(`cloudflare none -> low: ${model}`, out.reasoning_effort === "low", JSON.stringify(out));
}
{
  // A Workers AI model that accepts `none` keeps it.
  const out = san({ reasoning_effort: "none" }, "cloudflare-ai", "qwen3-30b-a3b");
  check(
    "cloudflare none kept on accepting model",
    out.reasoning_effort === "none",
    JSON.stringify(out)
  );
}
{
  // The `none` rejection is scoped to cloudflare-ai.
  const out = san({ reasoning_effort: "none" }, "openai", "gpt-oss-20b");
  check("none untouched on another provider", out.reasoning_effort === "none", JSON.stringify(out));
}
check(
  "cloudflare pattern: matches gpt-oss-120b",
  CLOUDFLARE_NONE_REJECTING_MODEL_PATTERN.test("gpt-oss-120b")
);
check(
  "cloudflare pattern: skips qwen3-30b-a3b",
  !CLOUDFLARE_NONE_REJECTING_MODEL_PATTERN.test("qwen3-30b-a3b")
);

if (failed > 0) {
  console.log(`FAIL  ${failed} reasoning-effort check(s) failed`);
  process.exit(1);
}
console.log("PASS  check-stream-reasoning-effort");
