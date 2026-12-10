// Model names that equal a built-in property of a plain object ("constructor", "toString",
// "__proto__") are ordinary unknown names. The resolver must answer them with strings, never
// with a function or an object taken from Object.prototype.
import { parseModel, getModelInfoCore, resolveProviderAlias } from "../../open-sse/services/model.ts";

let failed = false;
function check(name: string, ok: boolean, detail = "") {
  if (ok) console.log(`PASS ${name}`);
  else {
    failed = true;
    console.log(`FAIL ${name}${detail ? `: ${detail}` : ""}`);
  }
}
const kind = (v: unknown) => (v === null ? "null" : typeof v);
const isStrOrNull = (v: unknown) => v === null || typeof v === "string";

for (const word of ["constructor", "toString", "__proto__", "hasOwnProperty", "valueOf"]) {
  const alias = resolveProviderAlias(word);
  check(`resolveProviderAlias(${word}) is a string`, typeof alias === "string", kind(alias));

  const parsed = parseModel(`${word}/some-model`);
  check(`parseModel(${word}/some-model).provider is a string`, isStrOrNull(parsed.provider), kind(parsed.provider));

  const prefixed = await getModelInfoCore(`openai/${word}`, {});
  check(`getModelInfoCore(openai/${word}).model is the name`, prefixed.model === word, `${kind(prefixed.model)} ${String(prefixed.model).slice(0, 40)}`);

  const scoped = await getModelInfoCore(`${word}/name`, {});
  check(`getModelInfoCore(${word}/name) keeps the model name`, scoped.model === "name", `${kind(scoped.model)} ${String(scoped.model).slice(0, 40)}`);
  check(`getModelInfoCore(${word}/name).provider is a string`, isStrOrNull(scoped.provider), kind(scoped.provider));

  const bare = await getModelInfoCore(word, {});
  check(`getModelInfoCore(${word}).model is the name`, bare.model === word, `${kind(bare.model)} ${String(bare.model).slice(0, 40)}`);
}

// Working names stay as they were.
const kr = await getModelInfoCore("kr/claude-sonnet-4-5", {});
check("kr/claude-sonnet-4-5 still maps to kiro claude-sonnet-4.5", kr.provider === "kiro" && kr.model === "claude-sonnet-4.5", JSON.stringify(kr));
const oa = await getModelInfoCore("openai/gpt-4o", {});
check("openai/gpt-4o unchanged", oa.provider === "openai" && oa.model === "gpt-4o", JSON.stringify(oa));
const cross = await getModelInfoCore("anthropic/claude-opus-4.5", {});
check("cross-proxy alias still applied, the explicit provider kept", cross.provider === "anthropic" && cross.model === "claude-opus-4-5", JSON.stringify(cross));
const legacy = await getModelInfoCore("claude-opus-4.5", {});
check("the bare legacy name still maps to the dated snapshot", legacy.model === "claude-opus-4-5-20251101", JSON.stringify(legacy));
check("agy alias still antigravity", resolveProviderAlias("agy") === "antigravity");
check("opencode slug still opencode-zen", resolveProviderAlias("opencode") === "opencode-zen");

process.exit(failed ? 1 : 0);
