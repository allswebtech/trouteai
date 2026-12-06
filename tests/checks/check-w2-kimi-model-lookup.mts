// The Kimi static model tables are plain objects looked up by the model name a caller sends.
// A name that is a built-in object property (constructor, toString, __proto__) must count as
// unknown: the Kimi Web executor answers 400 "Unsupported Kimi Web model" only when the lookup
// gives null (executors/kimi-web.ts), and a non-null result there sends a request without a
// scenario upstream. Real model names must still resolve as before. No network.
import {
  resolveKimiWebModelConfig,
  resolveKimiWebReasoningEffort,
} from "../../open-sse/config/providers/registry/kimi/web/runtime.ts";
import { getKimiCodeStaticThinkingPolicy } from "../../open-sse/config/providers/registry/kimi/coding/runtime.ts";
import { resolveModelConfig } from "../../open-sse/executors/kimi-web.ts";

function check(ok: boolean, label: string) {
  console.log(`${ok ? "PASS" : "FAIL"} ${label}`);
}

const BUILT_IN_NAMES = ["constructor", "toString", "__proto__", "hasOwnProperty", "valueOf"];

for (const name of BUILT_IN_NAMES) {
  check(resolveKimiWebModelConfig(name) === null, `kimi-web table: "${name}" is unknown`);
  check(resolveModelConfig(name) === null, `kimi-web executor guard: "${name}" is unknown`);
  check(getKimiCodeStaticThinkingPolicy(name) === null, `kimi-coding table: "${name}" is unknown`);
}

// Real names keep their answers.
const k3 = resolveKimiWebModelConfig("k3");
check(k3?.scenario === "SCENARIO_OK_COMPUTER", "kimi-web k3 keeps its scenario");
check(resolveKimiWebModelConfig("k2d6")?.scenario === "SCENARIO_K2D5", "kimi-web k2d6 keeps its scenario");
check(resolveKimiWebModelConfig("k4") === null, "kimi-web unknown real-looking name is unknown");
check(
  k3 !== null && resolveKimiWebReasoningEffort("low", k3) === "REASONING_EFFORT_LOW",
  "kimi-web k3 reasoning effort low still resolves"
);
check(getKimiCodeStaticThinkingPolicy("k3")?.defaultThinkingEffort === "max", "kimi-coding k3 keeps max");
check(getKimiCodeStaticThinkingPolicy(42) === null, "kimi-coding non-text name is unknown");
