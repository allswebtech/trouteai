// The reasoning_content placeholder injector must not add a second reasoning carrier to an
// assistant message that already carries `reasoning_content` OR the `reasoning` alias, as a
// non-empty string or a non-empty array — serde-based upstreams (DeepSeek, Kimi, GLM) alias the
// two and reject a duplicate with 400. Run from the repository root:
//   DATA_DIR=$(mktemp -d) npx tsx --tsconfig tsconfig.json tests/checks/check-stream-reasoning-carrier.mts
import { injectReasoningContentForThinkingModel } from "../../open-sse/utils/reasoningContentInjector.ts";

let failed = 0;
const check = (name: string, ok: boolean, detail = "") => {
  if (!ok) failed++;
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`);
};

const PLACEHOLDER = " ";
type Msg = Record<string, unknown>;
const run = (messages: Msg[]) =>
  (injectReasoningContentForThinkingModel({ messages }) as { messages: Msg[] }).messages;

// Existing carriers: left untouched (no second field injected).
{
  const [m] = run([{ role: "assistant", content: "a", reasoning_content: "thought" }]);
  check("string reasoning_content untouched", m.reasoning_content === "thought");
}
{
  const [m] = run([{ role: "assistant", content: "a", reasoning: "thought" }]);
  check(
    "reasoning alias present: no placeholder added",
    m.reasoning === "thought" && m.reasoning_content === undefined,
    JSON.stringify(m)
  );
}
{
  const [m] = run([{ role: "assistant", content: "a", reasoning_content: [{ type: "text", text: "t" }] }]);
  check(
    "array reasoning_content untouched",
    Array.isArray(m.reasoning_content),
    JSON.stringify(m)
  );
}
{
  const [m] = run([{ role: "assistant", content: "a", reasoning: [{ type: "text", text: "t" }] }]);
  check(
    "array reasoning alias: no placeholder added",
    Array.isArray(m.reasoning) && m.reasoning_content === undefined,
    JSON.stringify(m)
  );
}

// No carrier / empty carrier: placeholder injected.
{
  const [m] = run([{ role: "assistant", content: "a" }]);
  check("missing reasoning: placeholder injected", m.reasoning_content === PLACEHOLDER, JSON.stringify(m));
}
{
  const [m] = run([{ role: "assistant", content: "a", reasoning_content: "" }]);
  check("empty reasoning_content: placeholder injected", m.reasoning_content === PLACEHOLDER, JSON.stringify(m));
}
{
  const [m] = run([{ role: "assistant", content: "a", reasoning: [] }]);
  check("empty reasoning array: placeholder injected", m.reasoning_content === PLACEHOLDER, JSON.stringify(m));
}

// Non-assistant messages are never touched.
{
  const [m] = run([{ role: "user", content: "hi" }]);
  check("user message untouched", m.reasoning_content === undefined, JSON.stringify(m));
}

if (failed > 0) {
  console.log(`FAIL  ${failed} reasoning-carrier check(s) failed`);
  process.exit(1);
}
console.log("PASS  check-stream-reasoning-carrier");
