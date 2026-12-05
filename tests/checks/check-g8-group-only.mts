// The rules of a key group apply to a key that has no allow list of its own. Before, they were read
// only for a key with its own allow list (or the public-models switch), so a key restricted only by
// its groups was unrestricted. Combos stay under the key's combo list, as for a key with its own
// model list. In-process, no server.
//
//   DATA_DIR=$(mktemp -d) npx tsx --tsconfig tsconfig.json tests/checks/check-g8-group-only.mts
import { createApiKey, isModelAllowedForKey } from "../../src/lib/db/apiKeys.ts";
import {
  addGroupPermission,
  addKeyToGroup,
  createKeyGroup,
} from "../../src/lib/db/apiKeyGroups.ts";
import { createCombo } from "../../src/lib/db/combos.ts";
import {
  enforceApiKeyPolicy,
  validateApiKeyRoutingTarget,
} from "../../src/shared/utils/apiKeyPolicy.ts";

process.env.API_KEY_SECRET ||= "fake-check-secret-0000000000000000";

let failed = 0;
const check = (name: string, ok: boolean, detail = "") => {
  if (!ok) failed++;
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`);
};

function request(key: string, path = "/v1/chat/completions"): Request {
  return new Request(`http://localhost${path}`, {
    method: "POST",
    headers: { authorization: `Bearer ${key}`, "content-type": "application/json" },
  });
}

async function policyStatus(key: string, model: string, path?: string): Promise<number> {
  const result = await enforceApiKeyPolicy(request(key, path), model);
  return result.rejection ? result.rejection.status : 200;
}

await createCombo({ name: "g8-only-combo", strategy: "priority", models: ["openai/gpt-4o"] });

let n = 0;
async function newKey(): Promise<{ id: string; key: string }> {
  n++;
  return (await createApiKey(`g8-group-only-${n}`, "fake-machine-0001")) as {
    id: string;
    key: string;
  };
}

// 1. A deny rule in the key's group.
const denied = await newKey();
const denyGroup = createKeyGroup("g8-only-deny");
addGroupPermission(denyGroup.id, "openai/*", "deny");
addKeyToGroup(denied.id, denyGroup.id);
let status = await policyStatus(denied.key, "openai/gpt-4o");
check(
  "/v1/chat/completions refuses openai/gpt-4o by the group's deny rule",
  status === 403,
  String(status)
);
status = await policyStatus(denied.key, "openai/gpt-4o", "/v1/messages");
check("/v1/messages refuses it as well", status === 400, String(status));
status = await policyStatus(denied.key, "anthropic/claude-sonnet-4-5");
check("a model the rule does not name is let in", status === 200, String(status));
let allowed = await isModelAllowedForKey(denied.key, "openai/gpt-4o");
check("the model list leaves openai/gpt-4o out", allowed === false, String(allowed));
const routed = await validateApiKeyRoutingTarget(
  request(denied.key),
  denied.key,
  { id: denied.id },
  "openai/gpt-4o"
);
check(
  "a routing target the group denies is refused",
  routed?.status === 403,
  String(routed?.status)
);

// 2. Allow rules in the key's group make an allow list.
const listed = await newKey();
const allowGroup = createKeyGroup("g8-only-allow");
addGroupPermission(allowGroup.id, "anthropic/*", "allow");
addKeyToGroup(listed.id, allowGroup.id);
status = await policyStatus(listed.key, "anthropic/claude-sonnet-4-5");
check("an allowed model is let in", status === 200, String(status));
status = await policyStatus(listed.key, "openai/gpt-4o");
check("a model outside the group's allow rules is refused", status === 403, String(status));
status = await policyStatus(listed.key, "g8-only-combo");
check("a combo is let in, as for a key with its own model list", status === 200, String(status));
status = await policyStatus(listed.key, "auto/fast");
check("auto/ is let in, as for a key with its own model list", status === 200, String(status));

// 3. A group that is switched off does not restrict.
const offKey = await newKey();
const offGroup = createKeyGroup("g8-only-off");
addGroupPermission(offGroup.id, "*", "deny");
addKeyToGroup(offKey.id, offGroup.id);
const { updateKeyGroup } = await import("../../src/lib/db/apiKeyGroups.ts");
updateKeyGroup(offGroup.id, { isActive: false });
status = await policyStatus(offKey.key, "openai/gpt-4o");
check("a switched-off group does not restrict", status === 200, String(status));

process.exit(failed > 0 ? 1 : 0);
