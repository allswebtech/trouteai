// A key limited to some endpoint categories (allowedEndpoints) is held to them on every address
// that reaches the same handler: the /api/v1 route itself, the /v1/v1 double prefix, the root
// aliases, the provider-scoped routes, the VS Code token routes and the Ollama, Antigravity and
// Gemini forms of chat. The category was read from the /v1 form only, so a key limited to
// embeddings could chat through /api/v1/chat/completions. In-process, no server.
//
//   DATA_DIR=$(mktemp -d) npx tsx --tsconfig tsconfig.json tests/checks/check-w2-endpoint-scope.mts
import { createApiKey, updateApiKeyPermissions } from "../../src/lib/db/apiKeys.ts";
import { resolveEndpointCategory } from "../../src/shared/constants/endpointCategories.ts";
import { enforceApiKeyPolicy } from "../../src/shared/utils/apiKeyPolicy.ts";

// Set after the imports: an import can replace the global fetch. Nothing here may go out.
const fetched: string[] = [];
globalThis.fetch = (async (input: RequestInfo | URL) => {
  fetched.push(String(input instanceof Request ? input.url : input));
  throw new Error("no network in this check");
}) as typeof fetch;

process.env.API_KEY_SECRET ||= "fake-check-secret-" + "0".repeat(16);

let failed = 0;
const check = (name: string, ok: boolean, detail = "") => {
  if (!ok) failed++;
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`);
};

async function statusOf(key: string, path: string): Promise<number> {
  const request = new Request(`http://localhost${path}`, {
    method: "POST",
    headers: { authorization: `Bearer ${key}`, "content-type": "application/json" },
  });
  const result = await enforceApiKeyPolicy(request, "openai/gpt-4o");
  return result.rejection ? result.rejection.status : 200;
}

async function keyWith(name: string, allowedEndpoints: string[] | null) {
  const key = (await createApiKey(name, "fake-machine-0001")) as { id: string; key: string };
  if (allowedEndpoints) await updateApiKeyPermissions(key.id, { allowedEndpoints } as never);
  return key.key;
}

const CHAT_PATHS = [
  "/v1/chat/completions",
  "/api/v1/chat/completions",
  "/v1/messages",
  "/api/v1/messages",
  "/api/v1/responses",
  "/v1/v1/chat/completions",
  "/chat/completions",
  "/responses",
  "/codex/responses",
  "/v1/providers/openai/chat/completions",
  "/api/v1/providers/openai/chat/completions",
  "/v1/api/chat",
  "/api/v1/api/chat",
  "/api/v1/antigravity",
  "/v1beta/models/gemini-2.5-pro:generateContent",
  "/api/v1beta/models/gemini-2.5-pro:streamGenerateContent",
  "/api/v1/vscode/tok-example/chat/completions",
  "/api/v1/vscode/raw/tok-example/v1/chat/completions",
  "/api/v1/vscode/tok-example/api/chat",
  "/api/v1/vscode/tok-example/responses",
];
const EMBEDDING_PATHS = [
  "/v1/embeddings",
  "/api/v1/embeddings",
  "/v1/providers/openai/embeddings",
  "/api/v1/providers/openai/embeddings",
];

const embeddingsOnly = await keyWith("w2-scope-embeddings", ["embeddings"]);
for (const path of CHAT_PATHS) {
  const status = await statusOf(embeddingsOnly, path);
  check(`an embeddings-only key is refused chat on ${path}`, status === 403, String(status));
}
for (const path of EMBEDDING_PATHS) {
  const status = await statusOf(embeddingsOnly, path);
  check(`an embeddings-only key is let in on ${path}`, status === 200, String(status));
}

const chatOnly = await keyWith("w2-scope-chat", ["chat"]);
for (const path of CHAT_PATHS) {
  const status = await statusOf(chatOnly, path);
  check(`a chat-only key is let in on ${path}`, status === 200, String(status));
}
for (const path of [...EMBEDDING_PATHS, "/api/v1/images/generations", "/api/v1/audio/speech"]) {
  const status = await statusOf(chatOnly, path);
  check(`a chat-only key is refused ${path}`, status === 403, String(status));
}

const unlimited = await keyWith("w2-scope-none", null);
for (const path of [...CHAT_PATHS, ...EMBEDDING_PATHS]) {
  const status = await statusOf(unlimited, path);
  check(`a key without endpoint limits is let in on ${path}`, status === 200, String(status));
}

// Addresses outside the client API keep no category, as before.
for (const path of ["/api/keys", "/api/v1", "/v1/providers/suggested-models", "/api/settings"]) {
  const category = resolveEndpointCategory(path);
  check(`${path} has no endpoint category`, category === null, String(category));
}
check("/v1/models is still the models category", resolveEndpointCategory("/v1/models") === "models");

check("no request left the process", fetched.length === 0, fetched.join(", "));
process.exit(failed ? 1 : 0);
