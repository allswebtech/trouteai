// A key group without rules restricts nothing, and a group with only deny rules refuses only what
// they name. Before, either kind of group refused every model of a key in it that had an allow
// list of its own ("no allow rule matched"). Allow rules still make an allow list.
// In-process, no server.
//
//   DATA_DIR=$(mktemp -d) npx tsx --tsconfig tsconfig.json tests/checks/check-g8-group-empty.mts
import {
  createApiKey,
  isModelAllowedForKey,
  updateApiKeyPermissions,
} from "../../src/lib/db/apiKeys.ts";
import {
  addGroupPermission,
  addKeyToGroup,
  checkKeyModelAccess,
  createKeyGroup,
} from "../../src/lib/db/apiKeyGroups.ts";

process.env.API_KEY_SECRET ||= "fake-check-secret-0000000000000000";

let failed = 0;
const check = (name: string, ok: boolean, detail = "") => {
  if (!ok) failed++;
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`);
};

let n = 0;
async function keyWithOwnList(allowedModels: string[]): Promise<{ id: string; key: string }> {
  n++;
  const key = (await createApiKey(`g8-empty-${n}`, "fake-machine-0001")) as {
    id: string;
    key: string;
  };
  await updateApiKeyPermissions(key.id, { allowedModels });
  return key;
}

// 1. A group without rules.
const inEmpty = await keyWithOwnList(["openai/*"]);
const empty = createKeyGroup("g8-no-rules");
addKeyToGroup(inEmpty.id, empty.id);
let allowed = await isModelAllowedForKey(inEmpty.key, "openai/gpt-4o");
check(
  "a group without rules leaves the key's own openai/gpt-4o in",
  allowed === true,
  String(allowed)
);
check(
  "checkKeyModelAccess lets a model in for a group without rules",
  checkKeyModelAccess(inEmpty.id, "openai/gpt-4o").allowed === true
);
allowed = await isModelAllowedForKey(inEmpty.key, "anthropic/claude-sonnet-4-5");
check("the key's own list still keeps anthropic out", allowed === false, String(allowed));

// 2. A group with only a deny rule.
const inDenyOnly = await keyWithOwnList(["openai/*"]);
const denyOnly = createKeyGroup("g8-deny-only");
addGroupPermission(denyOnly.id, "openai/gpt-4o-mini", "deny");
addKeyToGroup(inDenyOnly.id, denyOnly.id);
allowed = await isModelAllowedForKey(inDenyOnly.key, "openai/gpt-4o");
check("a deny-only group leaves openai/gpt-4o in", allowed === true, String(allowed));
allowed = await isModelAllowedForKey(inDenyOnly.key, "openai/gpt-4o-mini");
check("a deny-only group refuses the model it names", allowed === false, String(allowed));

// 3. Allow rules still make an allow list.
const inAllow = await keyWithOwnList(["openai/*"]);
const allowGroup = createKeyGroup("g8-allow-list");
addGroupPermission(allowGroup.id, "openai/gpt-4o", "allow");
addKeyToGroup(inAllow.id, allowGroup.id);
allowed = await isModelAllowedForKey(inAllow.key, "openai/gpt-4o");
check("an allow rule lets its model in", allowed === true, String(allowed));
allowed = await isModelAllowedForKey(inAllow.key, "openai/gpt-4o-mini");
check("a model no allow rule names stays out", allowed === false, String(allowed));

// 4. A rule-less group next to an allow group: the allow rules decide.
const inBoth = await keyWithOwnList(["openai/*"]);
addKeyToGroup(inBoth.id, empty.id);
addKeyToGroup(inBoth.id, allowGroup.id);
allowed = await isModelAllowedForKey(inBoth.key, "openai/gpt-4o-mini");
check("with an allow group as well, the allow rules decide", allowed === false, String(allowed));

process.exit(failed > 0 ? 1 : 0);
