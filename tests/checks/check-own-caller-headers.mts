// Two headers belong to the gateway's own callers only: x-internal-test: combo-health-check (the
// live test, which skips the breaker, cooldowns, quota policy and off switches) and
// x-trouteai-connection (picks the account). A client's request with them runs as a normal one;
// the gateway's own test call (the per-process token) and the dashboard's session keep them.
// In-process, fetch is replaced: no server, no network. Run from the repository root:
//   DATA_DIR=$(mktemp -d) npx tsx --tsconfig tsconfig.json tests/checks/check-own-caller-headers.mts
import { POST as messagesPost } from "../../src/app/api/v1/messages/route.ts";
import { createProviderConnection, updateProviderConnection } from "../../src/lib/db/providers.ts";
import { INTERNAL_CALL_HEADER, internalCallToken } from "../../src/lib/internalCall.ts";
import { resolveSelfLoopBearer } from "../../src/shared/middleware/chatAdmissionIdentity.ts";
import { createApiKey } from "../../src/lib/db/apiKeys.ts";

// The /v1 routes check the caller's key themselves (an in-process call has no authz proxy in
// front): a client sends its key, the gateway's own test call the process's self-loop bearer
// (as the live model test does).
process.env.API_KEY_SECRET ||= "fake-check-secret-0000000000000000";
const CLIENT_KEY = ((await createApiKey("check client", "check-machine")) as { key: string }).key;
const client = { authorization: `Bearer ${CLIENT_KEY}` };

const write = (line: string) => process.stdout.write(line + "\n");
for (const k of ["log", "info", "warn", "debug", "error"] as const) console[k] = () => {};
let failed = 0;
const check = (name: string, ok: boolean, detail = "") => {
  if (!ok) failed++;
  write(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`);
};

let keysUsed: string[] = [];
globalThis.fetch = (async (input: unknown, init: { headers?: any; body?: string } = {}) => {
  const url = String(input instanceof Request ? input.url : input);
  if (!url.startsWith("https://api.anthropic.com/")) return new Response("{}", { status: 404 });
  keysUsed.push(new Headers(init.headers || {}).get("x-api-key") || "");
  const body = JSON.parse(String(init.body || "{}"));
  return new Response(
    JSON.stringify({
      id: "msg_fake_o",
      type: "message",
      role: "assistant",
      model: body.model,
      content: [{ type: "text", text: "OK" }],
      stop_reason: "end_turn",
      stop_sequence: null,
      usage: { input_tokens: 3, output_tokens: 1 },
    }),
    { headers: { "content-type": "application/json" } }
  );
}) as never;

const KEY_A = "sk-ant-api03-fake-own-a";
const KEY_B = "sk-ant-api03-fake-own-b";
await createProviderConnection({ provider: "anthropic", authType: "apikey", name: "a", apiKey: KEY_A, isActive: true });
const b = (await createProviderConnection({ provider: "anthropic", authType: "apikey", name: "b", apiKey: KEY_B, isActive: true })) as { id: string };
// B is cooling down: a normal request does not use it; only a forced live test does.
await updateProviderConnection(b.id, {
  rateLimitedUntil: new Date(Date.now() + 3_600_000).toISOString(),
  testStatus: "unavailable",
});

async function send(extra: Record<string, string>) {
  keysUsed = [];
  const res = await messagesPost(
    new Request("http://localhost/v1/messages", {
      method: "POST",
      headers: { "content-type": "application/json", "anthropic-version": "2023-06-01", ...extra },
      body: JSON.stringify({ model: "anthropic/claude-opus-5-5", max_tokens: 16, messages: [{ role: "user", content: "hi" }] }),
    }),
    {}
  );
  await res.text();
  return { status: res.status, keys: keysUsed };
}

const both = { "x-internal-test": "combo-health-check", "x-trouteai-connection": b.id };

const plain = await send({ ...client, ...both });
check(
  "a client's request with both headers runs as a normal one: the cooling account is not forced",
  plain.status === 200 && plain.keys.length > 0 && plain.keys.every((k) => k === KEY_A),
  `${plain.status} ${plain.keys.map((k) => (k === KEY_A ? "A" : k === KEY_B ? "B" : k)).join(",")}`
);

const spoofed = await send({ ...client, ...both, [INTERNAL_CALL_HEADER]: "not-the-token" });
check(
  "a made-up internal-call token changes nothing",
  spoofed.status === 200 && spoofed.keys.every((k) => k === KEY_A),
  `${spoofed.status} ${spoofed.keys.join(",")}`
);

const own = await send({
  authorization: `Bearer ${resolveSelfLoopBearer()}`,
  ...both,
  [INTERNAL_CALL_HEADER]: internalCallToken(),
});
check(
  "the gateway's own test call keeps them: the named account is asked, cooling or not",
  own.keys.length > 0 && own.keys.every((k) => k === KEY_B),
  `${own.status} ${own.keys.map((k) => (k === KEY_A ? "A" : k === KEY_B ? "B" : k)).join(",")}`
);

// The route's own key check reads the session cookie; the key stands in for it here, the stamp
// is what the authz proxy sets for a signed-in dashboard.
const dashboard = await send({
  ...client,
  "x-trouteai-connection": b.id,
  "x-trouteai-auth-kind": "dashboard_session",
});
check(
  "the dashboard's own session may pick the account (the other one is not used)",
  dashboard.keys.every((k) => k !== KEY_A),
  `${dashboard.status} ${dashboard.keys.join(",")}`
);

// The gateway's own refusal of a client's key is final: x-should-retry: false (the coding tool
// otherwise retried the gateway's 401 for minutes).
{
  const { NextRequest } = await import("next/server");
  const { runAuthzPipeline } = await import("../../src/server/authz/pipeline.ts");
  const refused = await runAuthzPipeline(
    new NextRequest("http://127.0.0.1/v1/messages", {
      method: "POST",
      headers: { "x-api-key": "sk-fake-not-a-gateway-key", "content-type": "application/json" },
      body: "{}",
    }),
    { enforce: true }
  );
  check(
    "the gateway's own 401 or 403 for a wrong key says x-should-retry: false",
    (refused.status === 401 || refused.status === 403) && refused.headers.get("x-should-retry") === "false",
    `${refused.status} x-should-retry=${refused.headers.get("x-should-retry")}`
  );
}

write(failed ? `\n${failed} FAILED` : "\nall passed");
process.exit(failed ? 1 : 0);
