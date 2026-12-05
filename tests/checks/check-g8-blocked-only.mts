// A key's own block list applies to a key that has no allow list. The block list wins over any
// allow entry in the key module (isModelAllowedForKey), and the model list already left a blocked
// model out, but the request policy read the key's model rules only when it had an allow list (or
// the public-models switch), so a blocked model was still served. In-process, no server.
//
//   DATA_DIR=$(mktemp -d) npx tsx --tsconfig tsconfig.json tests/checks/check-g8-blocked-only.mts
import { createApiKey, updateApiKeyPermissions } from "../../src/lib/db/apiKeys.ts";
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

await createCombo({ name: "g8-blocked-combo", strategy: "priority", models: ["openai/gpt-4o"] });

const key = (await createApiKey("g8-blocked-only", "fake-machine-0001")) as {
  id: string;
  key: string;
};
await updateApiKeyPermissions(key.id, { blockedModels: ["openai/gpt-4o", "claude-opus*"] });

let status = await policyStatus(key.key, "openai/gpt-4o");
check("/v1/chat/completions refuses a model on the block list", status === 403, String(status));
status = await policyStatus(key.key, "openai/gpt-4o", "/v1/messages");
check("/v1/messages refuses it as well", status === 400, String(status));
status = await policyStatus(key.key, "claude-opus-4-5");
check("a wildcard on the block list refuses the bare name", status === 403, String(status));
status = await policyStatus(key.key, "openai/gpt-4o-mini");
check("a model not on the block list is let in", status === 200, String(status));
status = await policyStatus(key.key, "g8-blocked-combo");
check("a combo is let in, as for a key with its own model list", status === 200, String(status));
const routed = await validateApiKeyRoutingTarget(
  request(key.key),
  key.key,
  { id: key.id, blockedModels: ["openai/gpt-4o"] } as never,
  "openai/gpt-4o"
);
check(
  "a routing target on the block list is refused",
  routed?.status === 403,
  String(routed?.status)
);

process.exit(failed > 0 ? 1 : 0);
