// An API key's allow list "provider/*" lets in that provider's models only. A different provider
// whose id merely starts with the same letters ("qwen" and "qwen-cloud", "xai" and "xai-oauth") is
// another account and stays out, also when the client writes its short alias. What the key could
// use before stays the same: its own provider, a bare model name, and every block-list answer.
// In-process, made-up data only.
//
//   DATA_DIR=$(mktemp -d) npx tsx --tsconfig tsconfig.json tests/checks/check-w2-key-provider-prefix.mts
import {
  createApiKey,
  isModelAllowedForKey,
  updateApiKeyPermissions,
} from "../../src/lib/db/apiKeys.ts";
import { enforceApiKeyPolicy } from "../../src/shared/utils/apiKeyPolicy.ts";

process.env.API_KEY_SECRET ||= "fake-check-secret-" + "0".repeat(16);

let failed = 0;
const check = (name: string, ok: boolean, detail = "") => {
  if (!ok) failed++;
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`);
};

let n = 0;
async function keyWith(perms: { allowedModels?: string[]; blockedModels?: string[] }) {
  n++;
  const key = (await createApiKey(`prefix-${n}`, "machine-example")) as { id: string; key: string };
  await updateApiKeyPermissions(key.id, perms);
  return key.key;
}

const allowed = (key: string, model: string) => isModelAllowedForKey(key, model);

// 1. Another provider with a longer id is not covered by "provider/*".
const qwenKey = await keyWith({ allowedModels: ["qwen/*"] });
check("qwen/* lets in qwen/example-model", (await allowed(qwenKey, "qwen/example-model")) === true);
check(
  "qwen/* keeps out qwen-cloud/example-model",
  (await allowed(qwenKey, "qwen-cloud/example-model")) === false
);
check(
  "qwen/* keeps out qwc/example-model (the alias of qwen-cloud)",
  (await allowed(qwenKey, "qwc/example-model")) === false
);

const xaiKey = await keyWith({ allowedModels: ["xai/*"] });
check("xai/* lets in xai/example-model", (await allowed(xaiKey, "xai/example-model")) === true);
check(
  "xai/* keeps out xai-oauth/example-model",
  (await allowed(xaiKey, "xai-oauth/example-model")) === false
);

// The request policy that /v1/chat/completions and /v1/messages run refuses it too.
const request = new Request("http://localhost/v1/chat/completions", {
  method: "POST",
  headers: { authorization: `Bearer ${xaiKey}`, "content-type": "application/json" },
});
const refused = await enforceApiKeyPolicy(request, "xai-oauth/example-model");
check(
  "the request policy refuses xai-oauth/example-model for an xai/* key",
  refused.rejection !== null && refused.rejection !== undefined,
  refused.rejection ? String(refused.rejection.status) : "let in"
);
const letIn = await enforceApiKeyPolicy(
  new Request("http://localhost/v1/chat/completions", {
    method: "POST",
    headers: { authorization: `Bearer ${xaiKey}`, "content-type": "application/json" },
  }),
  "xai/example-model"
);
check("the request policy lets xai/example-model in for an xai/* key", !letIn.rejection);

// 2. Unchanged: a bare model name, the key's own provider written as its alias, other patterns.
const claudeKey = await keyWith({ allowedModels: ["claude/*"] });
check(
  "claude/* still lets in the bare name claude-sonnet-4-5",
  (await allowed(claudeKey, "claude-sonnet-4-5")) === true
);
check(
  "claude/* still lets in cc/claude-opus-4-5",
  (await allowed(claudeKey, "cc/claude-opus-4-5")) === true
);
const openaiKey = await keyWith({ allowedModels: ["openai/*"] });
check("openai/* still lets in openai/gpt-4o", (await allowed(openaiKey, "openai/gpt-4o")) === true);
check(
  "openai/* still keeps out anthropic/claude-sonnet-4-5",
  (await allowed(openaiKey, "anthropic/claude-sonnet-4-5")) === false
);
const kiroKey = await keyWith({ allowedModels: ["kr/*"] });
check(
  "kr/* still lets in kiro/claude-sonnet-4.5",
  (await allowed(kiroKey, "kiro/claude-sonnet-4.5")) === true
);

// 3. Unchanged: block lists answer as before, the longer id included.
const blockKey = await keyWith({ blockedModels: ["xai/*"] });
check("block xai/* still refuses xai/example-model", (await allowed(blockKey, "xai/example-model")) === false);
check(
  "block xai/* still refuses xai-oauth/example-model",
  (await allowed(blockKey, "xai-oauth/example-model")) === false
);
check(
  "block xai/* still lets in openai/gpt-4o",
  (await allowed(blockKey, "openai/gpt-4o")) === true
);

process.exit(failed ? 1 : 0);
