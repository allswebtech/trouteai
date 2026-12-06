// A payload rule writes into the request body it is applied to, and nowhere else. A rule path
// that starts with "__proto__" must not reach Object.prototype (which every object of the
// server shares); ordinary paths keep working as before.
import { applyPayloadRules, normalizePayloadRulesConfig } from "../../open-sse/services/payloadRules.ts";

let failed = false;
function check(name: string, ok: boolean, detail = "") {
  if (ok) console.log(`PASS ${name}`);
  else {
    failed = true;
    console.log(`FAIL ${name}${detail ? `: ${detail}` : ""}`);
  }
}

const MARK = "w2PayloadMark";
const proto = Object.prototype as Record<string, unknown>;
function cleanup() {
  delete proto[MARK];
}

for (const kind of ["override", "default", "defaultRaw"] as const) {
  cleanup();
  const rules = normalizePayloadRulesConfig({
    [kind]: [{ models: [{ name: "*" }], params: { [`__proto__.${MARK}`]: "set" } }],
  });
  applyPayloadRules({ model: "m", messages: [] }, "m", "openai", rules);
  const leaked = ({} as Record<string, unknown>)[MARK];
  check(`${kind} rule __proto__.${MARK} leaves Object.prototype alone`, leaked === undefined, String(leaked));
  cleanup();
}

cleanup();
const nested = normalizePayloadRulesConfig({
  override: [{ models: [{ name: "*" }], params: { [`metadata.__proto__.${MARK}`]: "set" } }],
});
applyPayloadRules({ model: "m", metadata: { a: 1 } }, "m", "openai", nested);
check("nested __proto__ path leaves Object.prototype alone", ({} as Record<string, unknown>)[MARK] === undefined);
cleanup();

// Ordinary rules: unchanged behaviour.
const normal = normalizePayloadRulesConfig({
  default: [{ models: [{ name: "gpt-*" }], params: { temperature: 0.2, "reasoning.effort": "low" } }],
  override: [{ models: [{ name: "gpt-*" }], params: { "messages.0.role": "system" } }],
  filter: [{ models: [{ name: "gpt-*" }], params: ["metadata.trace"] }],
  defaultRaw: [{ models: [{ name: "gpt-*" }], params: { response_format: '{"type":"json_object"}' } }],
});
const out = applyPayloadRules(
  { model: "gpt-x", messages: [{ role: "user", content: "hi" }], metadata: { trace: 1, keep: 2 } },
  "gpt-x",
  "openai",
  normal
);
const p = out.payload as Record<string, any>;
check("default sets temperature", p.temperature === 0.2);
check("default sets nested reasoning.effort", p.reasoning?.effort === "low");
check("override sets messages.0.role", p.messages[0].role === "system");
check("filter removes metadata.trace", !("trace" in p.metadata) && p.metadata.keep === 2);
check("defaultRaw parses JSON", p.response_format?.type === "json_object");
check("five rules applied", out.applied.length === 5, String(out.applied.length));
const other = applyPayloadRules({ model: "claude-x", temperature: 1 }, "claude-x", "openai", normal);
check("rules for other models do nothing", (other.payload as any).temperature === 1 && other.applied.length === 0);

process.exit(failed ? 1 : 0);
