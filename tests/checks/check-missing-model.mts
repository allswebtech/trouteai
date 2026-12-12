// A model the upstream says does not exist (404). The first answer is that 404; while the model
// is locked for it, the next request for it answers the same 404 not_found_error with the
// upstream's words (never a 429, never "usage limit"), alone and through a combo, and the
// account keeps serving its other models.
// In-process, fetch is replaced: no server, no network. Run from the repository root:
//   DATA_DIR=$(mktemp -d) npx tsx --tsconfig tsconfig.json tests/checks/check-missing-model.mts
import { POST as messagesPost } from "../../src/app/api/v1/messages/route.ts";
import { createProviderConnection } from "../../src/lib/db/providers.ts";
import { createCombo } from "../../src/lib/db/combos.ts";
import { createApiKey } from "../../src/lib/db/apiKeys.ts";

// The /v1 routes check the client's key themselves (an in-process call has no authz proxy
// in front), so the requests carry a real key of the throwaway database.
process.env.API_KEY_SECRET ||= "fake-check-secret-0000000000000000";
const CLIENT_KEY = ((await createApiKey("check client", "check-machine")) as { key: string }).key;

const write = (line: string) => process.stdout.write(line + "\n");
for (const k of ["log", "info", "warn", "debug", "error"] as const) console[k] = () => {};
let failed = 0;
const check = (name: string, ok: boolean, detail = "") => {
  if (!ok) failed++;
  write(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`);
};

let calls: string[] = [];
globalThis.fetch = (async (input: unknown, init: { body?: string } = {}) => {
  const url = String(input instanceof Request ? input.url : input);
  const body = JSON.parse(String(init.body || "{}"));
  calls.push(`${url} ${body.model}`);
  if (String(body.model).startsWith("claude-gone")) {
    return new Response(
      JSON.stringify({ type: "error", error: { type: "not_found_error", message: `model: ${body.model}` }, request_id: "req_gone_1" }),
      { status: 404, headers: { "content-type": "application/json", "request-id": "req_gone_1" } }
    );
  }
  return new Response(
    JSON.stringify({ id: "msg_fake_m", type: "message", role: "assistant", model: body.model, content: [{ type: "text", text: "OK" }], stop_reason: "end_turn", stop_sequence: null, usage: { input_tokens: 3, output_tokens: 1 } }),
    { headers: { "content-type": "application/json" } }
  );
}) as never;

await createProviderConnection({ provider: "anthropic", authType: "apikey", name: "m", apiKey: "sk-ant-api03-fake-missing", isActive: true });

async function send(model: string) {
  calls = [];
  const res = await messagesPost(
    new Request("http://localhost/v1/messages", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "anthropic-version": "2023-06-01",
        authorization: `Bearer ${CLIENT_KEY}`,
      },
      body: JSON.stringify({ model, max_tokens: 8, messages: [{ role: "user", content: "hi" }] }),
    }),
    {}
  );
  const text = await res.text();
  let json: any = null;
  try {
    json = JSON.parse(text);
  } catch {}
  return { status: res.status, type: json?.error?.type, message: String(json?.error?.message ?? text), calls: calls.length };
}
const modelWords = (m: string) => /model/i.test(m) && !/usage limit/i.test(m);

for (const [label, model] of [
  ["alone", "anthropic/claude-gone-1"],
  ["through a combo", "gone-combo"],
] as const) {
  if (label === "through a combo") {
    await createCombo({ name: "gone-combo", strategy: "priority", models: ["anthropic/claude-gone-2"] });
  }
  const first = await send(model);
  check(`${label}: the first request answers the upstream's 404 not_found_error`, first.status === 404 && first.type === "not_found_error" && modelWords(first.message), `${first.status} ${first.type} ${first.message}`);
  const second = await send(model);
  check(`${label}: the next request answers the same 404 with model words (no 429, no usage limit)`, second.status === 404 && second.type === "not_found_error" && modelWords(second.message), `${second.status} ${second.type} ${second.message}`);
}
const other = await send("anthropic/claude-opus-5-5");
check("the account still serves its other models", other.status === 200, `${other.status} ${other.message.slice(0, 160)}`);

write(failed ? `\n${failed} FAILED` : "\nall passed");
process.exit(failed ? 1 : 0);
