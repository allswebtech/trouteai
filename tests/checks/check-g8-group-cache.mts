// A change to a key group takes effect on the next request, as a change to the key does: the
// 60-second model permission cache is cleared when a key joins or leaves a group, a rule is added
// or removed, or a group is switched off or removed. The key has an allow list of its own, so its
// group rules were read before as well. In-process, no server.
//
//   DATA_DIR=$(mktemp -d) npx tsx --tsconfig tsconfig.json tests/checks/check-g8-group-cache.mts
import {
  createApiKey,
  isModelAllowedForKey,
  updateApiKeyPermissions,
} from "../../src/lib/db/apiKeys.ts";
import {
  addGroupPermission,
  addKeyToGroup,
  clearGroupPermissions,
  createKeyGroup,
  deleteKeyGroup,
  removeGroupPermission,
  removeKeyFromGroup,
  updateKeyGroup,
} from "../../src/lib/db/apiKeyGroups.ts";

process.env.API_KEY_SECRET ||= "fake-check-secret-0000000000000000";

let failed = 0;
const check = (name: string, ok: boolean, detail = "") => {
  if (!ok) failed++;
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`);
};

const MODEL = "openai/gpt-4o";
const key = (await createApiKey("g8-cache", "fake-machine-0001")) as { id: string; key: string };
await updateApiKeyPermissions(key.id, { allowedModels: ["openai/*"] });
const ask = () => isModelAllowedForKey(key.key, MODEL);

check("the key's own model is let in (and the answer is cached)", (await ask()) === true);

const group = createKeyGroup("g8-cache-group");
const rule = addGroupPermission(group.id, "openai/*", "deny");
addKeyToGroup(key.id, group.id);
check("joining a group with a deny rule refuses at once", (await ask()) === false);

removeKeyFromGroup(key.id, group.id);
check("leaving the group lets the model in at once", (await ask()) === true);

addKeyToGroup(key.id, group.id);
check("joining again refuses again", (await ask()) === false);

removeGroupPermission(rule.id);
check("removing the deny rule lets the model in at once", (await ask()) === true);

addGroupPermission(group.id, "openai/*", "deny");
check("adding a deny rule refuses at once", (await ask()) === false);

updateKeyGroup(group.id, { isActive: false });
check("switching the group off lets the model in at once", (await ask()) === true);

updateKeyGroup(group.id, { isActive: true });
check("switching it on again refuses at once", (await ask()) === false);

clearGroupPermissions(group.id);
check("clearing the group's rules lets the model in at once", (await ask()) === true);

addGroupPermission(group.id, "openai/*", "deny");
check("a new deny rule refuses at once", (await ask()) === false);

deleteKeyGroup(group.id);
check("removing the group lets the model in at once", (await ask()) === true);

process.exit(failed > 0 ? 1 : 0);
