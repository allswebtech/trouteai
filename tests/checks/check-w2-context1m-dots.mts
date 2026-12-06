// Check that the long-context beta follows the model whatever way its version is written:
// the Anthropic API-key catalog writes `claude-sonnet-4.6`, the subscription catalog
// `claude-sonnet-4-6`, and both are the same model. Run from the repository root:
//   DATA_DIR=$(mktemp -d) npx tsx --tsconfig tsconfig.json tests/checks/check-w2-context1m-dots.mts
import {
  ANTHROPIC_BETA_API_KEY,
  CONTEXT_1M_BETA,
  mergeClientAnthropicBeta,
  modelSupportsContext1mBeta,
} from "../../open-sse/config/anthropicHeaders.ts";
import { anthropicProvider } from "../../open-sse/config/providers/registry/anthropic/index.ts";

let failed = 0;
function check(name: string, ok: boolean, detail = "") {
  if (!ok) failed++;
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`);
}

const dashed = (id: string) => id.replace(/(\d)\.(\d)/g, "$1-$2");

for (const id of ["claude-sonnet-4.6", "claude-opus-4.7", "claude-opus-4.8", "claude-opus-4.6"]) {
  check(`${id} takes the long-context beta like ${dashed(id)}`, modelSupportsContext1mBeta(id));
  const merged = mergeClientAnthropicBeta(ANTHROPIC_BETA_API_KEY, CONTEXT_1M_BETA, undefined, {
    model: id,
  });
  check(`a client's long-context beta for ${id} is forwarded`, merged.includes(CONTEXT_1M_BETA));
}

for (const id of ["claude-sonnet-4-6", "claude-opus-4-7", "claude-sonnet-4-6-20260101"]) {
  check(`${id} still takes the long-context beta`, modelSupportsContext1mBeta(id));
}

for (const id of [
  "claude-fable-5.2",
  "claude-fable-5-2",
  "claude-opus-5.5",
  "claude-haiku-4.5",
  "claude-sonnet-4.5",
  "claude-haiku-5-5",
]) {
  check(`${id} does not take the long-context beta`, !modelSupportsContext1mBeta(id));
  const merged = mergeClientAnthropicBeta(ANTHROPIC_BETA_API_KEY, CONTEXT_1M_BETA, undefined, {
    model: id,
  });
  check(`a client's long-context beta for ${id} is dropped`, !merged.includes(CONTEXT_1M_BETA));
}

const differ = anthropicProvider.models
  .map((m) => m.id)
  .filter((id) => modelSupportsContext1mBeta(id) !== modelSupportsContext1mBeta(dashed(id)));
check(
  "every Anthropic API-key catalog model gets the same answer as its dashed spelling",
  differ.length === 0,
  differ.join(", ")
);

process.exit(failed ? 1 : 0);
