// A key-group rule that names a provider applies to requests that resolve to that provider: a deny
// rule refuses them and an allow rule lets them in. The model pattern is held against the model
// the request resolved to (without its provider prefix) as well as against the name the client
// sent, and a provider written as its short prefix (kr) means the provider itself (kiro).
// The keys here have an allow list of their own, so their group rules were read before as well.
// In-process, no server.
//
//   DATA_DIR=$(mktemp -d) npx tsx --tsconfig tsconfig.json tests/checks/check-g8-group-provider.mts
import {
  createApiKey,
  isModelAllowedForKey,
  updateApiKeyPermissions,
} from "../../src/lib/db/apiKeys.ts";
import {
  addGroupPermission,
  addKeyToGroup,
  createKeyGroup,
} from "../../src/lib/db/apiKeyGroups.ts";
import { getModelInfo } from "../../src/sse/services/model.ts";
import { enforceApiKeyPolicy } from "../../src/shared/utils/apiKeyPolicy.ts";

process.env.API_KEY_SECRET ||= "fake-check-secret-0000000000000000";

let failed = 0;
const check = (name: string, ok: boolean, detail = "") => {
  if (!ok) failed++;
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`);
};

async function policyRejects(key: string, model: string): Promise<boolean> {
  const request = new Request("http://localhost/v1/chat/completions", {
    method: "POST",
    headers: { authorization: `Bearer ${key}`, "content-type": "application/json" },
  });
  return (await enforceApiKeyPolicy(request, model)).rejection !== null;
}

let n = 0;
async function keyWithOwnList(allowedModels: string[]): Promise<{ id: string; key: string }> {
  n++;
  const key = (await createApiKey(`g8-provider-${n}`, "fake-machine-0001")) as {
    id: string;
    key: string;
  };
  await updateApiKeyPermissions(key.id, { allowedModels });
  return key;
}

// 1. Deny rules that name a provider.
const denyKey = await keyWithOwnList(["openai/*", "anthropic/*", "kr/*", "gpt-4o"]);
const denyGroup = createKeyGroup("g8-deny-by-provider");
addGroupPermission(denyGroup.id, "*", "allow");
addGroupPermission(denyGroup.id, "*", "deny", "openai");
addGroupPermission(denyGroup.id, "claude-opus*", "deny", "kr");
addKeyToGroup(denyKey.id, denyGroup.id);

let allowed = await isModelAllowedForKey(denyKey.key, "openai/gpt-4o");
check("deny * for openai refuses openai/gpt-4o", allowed === false, String(allowed));
check("and the request policy refuses it", await policyRejects(denyKey.key, "openai/gpt-4o"));
allowed = await isModelAllowedForKey(denyKey.key, "anthropic/claude-sonnet-4-5");
check("deny * for openai leaves anthropic/claude-sonnet-4-5 in", allowed === true, String(allowed));
check(
  "and the request policy lets it in",
  !(await policyRejects(denyKey.key, "anthropic/claude-sonnet-4-5"))
);
allowed = await isModelAllowedForKey(denyKey.key, "kr/claude-opus-4.5");
check("deny claude-opus* for kr refuses kr/claude-opus-4.5", allowed === false, String(allowed));
allowed = await isModelAllowedForKey(denyKey.key, "kr/claude-sonnet-4.5");
check("deny claude-opus* for kr leaves kr/claude-sonnet-4.5 in", allowed === true, String(allowed));

// A bare name is held against the provider the router gives it.
const bare = await getModelInfo("gpt-4o");
if (bare?.provider === "openai") {
  allowed = await isModelAllowedForKey(denyKey.key, "gpt-4o");
  check(
    "deny * for openai refuses the bare gpt-4o the router sends to openai",
    allowed === false,
    String(allowed)
  );
} else {
  console.log(`SKIP  bare gpt-4o resolves to ${String(bare?.provider)} here, not openai`);
}

// 2. Allow rules that name a provider.
const allowKey = await keyWithOwnList(["openai/*", "anthropic/*"]);
const allowGroup = createKeyGroup("g8-allow-by-provider");
addGroupPermission(allowGroup.id, "claude-*", "allow", "anthropic");
addKeyToGroup(allowKey.id, allowGroup.id);

allowed = await isModelAllowedForKey(allowKey.key, "anthropic/claude-sonnet-4-5");
check(
  "allow claude-* for anthropic lets anthropic/claude-sonnet-4-5 in",
  allowed === true,
  String(allowed)
);
check(
  "and the request policy lets it in",
  !(await policyRejects(allowKey.key, "anthropic/claude-sonnet-4-5"))
);
allowed = await isModelAllowedForKey(allowKey.key, "openai/gpt-4o");
check("allow claude-* for anthropic keeps openai/gpt-4o out", allowed === false, String(allowed));

process.exit(failed > 0 ? 1 : 0);
