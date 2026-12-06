// A routing override that runs after the key policy (the web-search route model, task-aware
// routing) must not take a request to a model the API key may not use, as reasoning routing and
// the guardrail reroute already check: the request then keeps the model it asked for. A key that
// may use the route target is still routed as before. No account exists in the throwaway data
// folder, so nothing is sent anywhere; the answer names the model the request went to.
// In-process, fetch replaced after the imports. Run from the repository root:
//   sh tests/checks/run.sh check-w2-route-key.mts
const write = (line: string) => process.stdout.write(line + "\n");
for (const k of ["log", "info", "warn", "debug", "error"] as const) console[k] = () => {};
process.env.API_KEY_SECRET ||= "fake-check-secret-" + "0000000000000000";

let failed = 0;
const check = (name: string, ok: boolean, detail = "") => {
  if (!ok) failed++;
  write(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`);
};

const { createApiKey, updateApiKeyPermissions } = await import("../../src/lib/db/apiKeys.ts");
const { updateSettings } = await import("../../src/lib/db/settings.ts");
const { setTaskRoutingConfig } = await import("../../open-sse/services/taskAwareRouter.ts");
const { handleChat } = await import("../../src/sse/handlers/chat.ts");

const seen: string[] = [];
globalThis.fetch = (async (input: unknown) => {
  seen.push(String(input instanceof Request ? input.url : input));
  throw new Error("no network in this check");
}) as typeof fetch;

const ALLOWED = "openai/gpt-4o";
const TARGET = "anthropic/claude-sonnet-4-5";

const newKey = async (name: string) =>
  (await createApiKey(name, "fake-machine-0001")) as { id: string; key: string };
const limited = await newKey("route-openai-only");
await updateApiKeyPermissions(limited.id, { allowedModels: ["openai/*"] });
const open = await newKey("route-any-model");

async function ask(key: string, model: string, content: string, tools?: unknown[]) {
  const body: Record<string, unknown> = {
    model,
    max_tokens: 16,
    stream: false,
    messages: [{ role: "user", content }],
    ...(tools ? { tools } : {}),
  };
  const request = new Request("http://localhost/v1/chat/completions", {
    method: "POST",
    headers: { authorization: `Bearer ${key}`, "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  const res: Response = await handleChat(request, null, body);
  return { status: res.status, text: await res.text() };
}
const servedBy = (text: string, model: string) => text.includes(`serves '${model}'`);

// The key policy itself, unchanged: the limited key may not ask for the target directly.
{
  const r = await ask(limited.key, TARGET, "hello");
  check(
    "the limited key asking for the target directly is refused (403)",
    r.status === 403 && r.text.includes("is not allowed for this API key"),
    `${r.status} ${r.text.slice(0, 120)}`
  );
}

// Web-search route model.
await updateSettings({ webSearchRouteModel: TARGET });
const webSearch = [{ type: "web_search_preview" }];
{
  const r = await ask(limited.key, ALLOWED, "hello", webSearch);
  check(
    "web-search route: the limited key keeps its own model, not the route target",
    servedBy(r.text, ALLOWED) && !servedBy(r.text, TARGET),
    `${r.status} ${r.text.slice(0, 160)}`
  );
}
{
  const r = await ask(open.key, ALLOWED, "hello", webSearch);
  check(
    "web-search route: a key that may use the target is still routed to it",
    servedBy(r.text, TARGET),
    `${r.status} ${r.text.slice(0, 160)}`
  );
}
await updateSettings({ webSearchRouteModel: "" });

// Task-aware routing ("write a function" is a coding task).
setTaskRoutingConfig({
  enabled: true,
  detectionEnabled: true,
  taskModelMap: {
    coding: TARGET,
    creative: "",
    analysis: "",
    vision: "",
    summarization: "",
    background: "",
    chat: "",
  },
});
{
  const r = await ask(limited.key, ALLOWED, "write a function that adds two numbers");
  check(
    "task-aware route: the limited key keeps its own model, not the route target",
    servedBy(r.text, ALLOWED) && !servedBy(r.text, TARGET),
    `${r.status} ${r.text.slice(0, 160)}`
  );
}
{
  const r = await ask(open.key, ALLOWED, "write a function that adds two numbers");
  check(
    "task-aware route: a key that may use the target is still routed to it",
    servedBy(r.text, TARGET),
    `${r.status} ${r.text.slice(0, 160)}`
  );
}
setTaskRoutingConfig({ enabled: false });

check("no request left the process", seen.length === 0, seen.join(" "));
process.exit(failed ? 1 : 0);
