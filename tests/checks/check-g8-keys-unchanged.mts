// Keys that the key-group rules must leave alone: a key with no restriction and no group, a key in
// a group without rules, and keys whose allow rules cover their own models. Each is sent through
// the request policy (enforceApiKeyPolicy, as /v1/chat/completions and /v1/messages call it) and
// through isModelAllowedForKey (the /v1/models filter and the guardrail reroute), for provider
// models, Claude Code and Kiro names, bare names, auto/ and combos. All of them must be let in.
// In-process, no server.
//
//   DATA_DIR=$(mktemp -d) npx tsx --tsconfig tsconfig.json tests/checks/check-g8-keys-unchanged.mts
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
import { createCombo } from "../../src/lib/db/combos.ts";
import { enforceApiKeyPolicy } from "../../src/shared/utils/apiKeyPolicy.ts";

process.env.API_KEY_SECRET ||= "fake-check-secret-0000000000000000";

let failed = 0;
const check = (name: string, ok: boolean, detail = "") => {
  if (!ok) failed++;
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`);
};

await createCombo({ name: "g8-combo", strategy: "priority", models: ["openai/gpt-4o"] });

const ALL_MODELS = [
  "openai/gpt-4o",
  "anthropic/claude-sonnet-4-5",
  "cc/claude-opus-4-5",
  "claude/claude-sonnet-4-5",
  "kr/claude-sonnet-4.5",
  "kiro/claude-sonnet-4.5",
  "claude-sonnet-4-5",
  "gpt-4o",
  "auto/fast",
  "g8-combo",
  "combo/g8-combo",
];

async function policyLetsIn(key: string, model: string, path: string) {
  const request = new Request(`http://localhost${path}`, {
    method: "POST",
    headers: { authorization: `Bearer ${key}`, "content-type": "application/json" },
  });
  const result = await enforceApiKeyPolicy(request, model);
  if (!result.rejection) return { ok: true, detail: "let in" };
  return { ok: false, detail: `${result.rejection.status} ${await result.rejection.text()}` };
}

async function expectLetIn(label: string, key: string, models: string[], listModels: string[]) {
  for (const model of models) {
    for (const path of ["/v1/chat/completions", "/v1/messages"]) {
      const r = await policyLetsIn(key, model, path);
      check(`${label}: ${path} lets ${model} in`, r.ok, r.detail);
    }
  }
  for (const model of listModels) {
    const allowed = await isModelAllowedForKey(key, model);
    check(`${label}: ${model} is allowed for the model list`, allowed === true, String(allowed));
  }
}

let n = 0;
async function newKey(): Promise<{ id: string; key: string }> {
  n++;
  return (await createApiKey(`g8-unchanged-${n}`, "fake-machine-0001")) as {
    id: string;
    key: string;
  };
}

// 1. No restriction, no group.
const plain = await newKey();
await expectLetIn("unrestricted key", plain.key, ALL_MODELS, ALL_MODELS);

// 2. No restriction, in a group that has no rules.
const inEmptyGroup = await newKey();
const emptyGroup = createKeyGroup("g8-empty-group");
addKeyToGroup(inEmptyGroup.id, emptyGroup.id);
await expectLetIn("key in a group without rules", inEmptyGroup.key, ALL_MODELS, ALL_MODELS);

// 3. Own allow list for its own models, no group.
const ownModels = ["openai/*", "anthropic/*", "cc/*", "kr/*"];
const ownList = await newKey();
await updateApiKeyPermissions(ownList.id, { allowedModels: ownModels });
const ownListModels = [
  "openai/gpt-4o",
  "anthropic/claude-sonnet-4-5",
  "cc/claude-opus-4-5",
  "kr/claude-sonnet-4.5",
  "auto/fast",
  "g8-combo",
  "combo/g8-combo",
];
await expectLetIn(
  "key with its own allow list",
  ownList.key,
  ownListModels,
  ownListModels.slice(0, 4)
);

// 4. Own allow list and a group whose allow rules cover the same models.
const ownAndGroup = await newKey();
await updateApiKeyPermissions(ownAndGroup.id, { allowedModels: ownModels });
const allowGroup = createKeyGroup("g8-allow-group");
for (const pattern of ownModels) addGroupPermission(allowGroup.id, pattern, "allow");
addKeyToGroup(ownAndGroup.id, allowGroup.id);
await expectLetIn(
  "key with its own allow list and matching group allow rules",
  ownAndGroup.key,
  ownListModels,
  ownListModels.slice(0, 4)
);

// 5. Only group allow rules for its own models: those models and combos stay open.
const groupOnly = await newKey();
addKeyToGroup(groupOnly.id, allowGroup.id);
await expectLetIn(
  "key with only group allow rules",
  groupOnly.key,
  ownListModels,
  ownListModels.slice(0, 4)
);

process.exit(failed > 0 ? 1 : 0);
