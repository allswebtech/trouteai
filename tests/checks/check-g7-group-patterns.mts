// The model pattern of a key group is a plain wildcard: `*` stands for any text and every other
// character stands for itself. A dot does not match any character, a bracket or a parenthesis
// neither throws nor changes the meaning, and a pattern with many stars stays fast on a long model
// name (the client of the key chooses the model name). In-process, no server.
//
//   DATA_DIR=$(mktemp -d) npx tsx --tsconfig tsconfig.json tests/checks/check-g7-group-patterns.mts
import { createApiKey } from "../../src/lib/db/apiKeys.ts";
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
async function keyWithRule(pattern: string, accessType: "allow" | "deny"): Promise<string> {
  n++;
  const key = (await createApiKey(`group-pattern-${n}`, "fake-machine-0001")) as { id: string };
  const group = createKeyGroup(`group-${n}`);
  addGroupPermission(group.id, pattern, accessType);
  addKeyToGroup(key.id, group.id);
  return key.id;
}

function access(keyId: string, model: string): { allowed: boolean } | { error: string } {
  try {
    return { allowed: checkKeyModelAccess(keyId, model).allowed };
  } catch (error) {
    return { error: error instanceof Error ? error.message : String(error) };
  }
}

const allowed = (r: ReturnType<typeof access>) => "allowed" in r && r.allowed === true;
const refused = (r: ReturnType<typeof access>) => "allowed" in r && r.allowed === false;
const show = (r: ReturnType<typeof access>) => JSON.stringify(r);

// 1. The star still works as before.
const dotted = await keyWithRule("gpt-4.1*", "allow");
let r = access(dotted, "gpt-4.1-mini");
check("allow gpt-4.1* lets gpt-4.1-mini in", allowed(r), show(r));
r = access(dotted, "claude-sonnet");
check("allow gpt-4.1* keeps another model out", refused(r), show(r));

// 2. A dot is a dot.
r = access(dotted, "gpt-4x1-mini");
check("allow gpt-4.1* keeps gpt-4x1-mini out", refused(r), show(r));

// 3. Parentheses are themselves.
const parens = await keyWithRule("model(beta)*", "allow");
r = access(parens, "model(beta)-1");
check("allow model(beta)* lets model(beta)-1 in", allowed(r), show(r));

// 4. A pattern that is no valid regular expression does not throw in the request path.
const plus = await keyWithRule("c++*", "deny");
r = access(plus, "c++-coder");
check("deny c++* answers instead of throwing", "allowed" in r, show(r));
check("deny c++* refuses c++-coder", refused(r), show(r));
const bracket = await keyWithRule("claude-[*", "allow");
r = access(bracket, "claude-[x");
check("allow claude-[* answers and lets claude-[x in", allowed(r), show(r));

// 5. Many stars and a long model name the client chose: no slow backtracking.
const stars = await keyWithRule("*a*a*a*a*a*a*a*b", "allow");
const started = performance.now();
r = access(stars, "a".repeat(40));
const ms = performance.now() - started;
check("a many-star pattern on a 40-character name is fast", ms < 50, `${ms.toFixed(1)} ms`);
check("and it does not match", refused(r), show(r));
r = access(stars, "xaxaxaxaxaxaxaxb");
check("and the same pattern still matches its own shape", allowed(r), show(r));

process.exit(failed > 0 ? 1 : 0);
