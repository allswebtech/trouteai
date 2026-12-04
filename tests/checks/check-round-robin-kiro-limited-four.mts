// A round-robin combo of four Kiro accounts that all answer 429
// "Too many requests" (no Retry-After, as Kiro does) for the whole time, real path.
import { POST as messagesPost } from "../../src/app/api/v1/messages/route.ts";
import { createProviderConnection } from "../../src/lib/db/providers.ts";
import { createCombo } from "../../src/lib/db/combos.ts";
const out = (s: string) => process.stdout.write(s + "\n");
let failed = 0;
const check = (name: string, ok: boolean, detail = "") => { if (!ok) failed++; out(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`); };
const t0 = Date.now();
const calls: string[] = [];
globalThis.fetch = (async (input: unknown, init: { headers?: any } = {}) => {
  const url = String(input instanceof Request ? input.url : input);
  if (!/generateAssistantResponse/.test(url)) return new Response("{}", { status: 404 });
  const auth = new Headers(init.headers || {}).get("authorization") || "";
  calls.push(`${(auth.match(/fake-token-(\w)/) || [])[1] || "?"}@${Date.now() - t0}`);
  return new Response(JSON.stringify({ message: "Too many requests, please wait before trying again.", reason: "USER_REQUEST_RATE_EXCEEDED" }), { status: 429, headers: { "content-type": "application/json" } });
}) as never;
const mk = (name: string) => createProviderConnection({
  provider: "kiro", authType: "oauth", name, accessToken: `fake-token-${name}`, refreshToken: `fake-refresh-${name}`, isActive: true,
  expiresAt: new Date(Date.now() + 3600_000).toISOString(),
  providerSpecificData: { profileArn: "arn:aws:codewhisperer:us-east-1:000000000000:profile/TEST", authMethod: "builder-id" },
} as never);
const NAMES = ["alpha", "bravo", "charlie", "delta", "echo"].slice(0, Number(process.env.CHECK_ACCOUNTS || "4"));
const accounts: any[] = [];
for (const n of NAMES) accounts.push(await mk(n));
const step = (id: string) => ({ kind: "model", model: "kiro/claude-sonnet-5", providerId: "kiro", connectionId: id });
await createCombo({ name: "rr-kiro", strategy: "round-robin", models: accounts.map((a) => step(a.id)) });
async function send(conv: string) {
  const request = new Request("http://localhost/v1/messages", {
    method: "POST",
    headers: { "content-type": "application/json", "anthropic-version": "2023-06-01", authorization: "Bearer gateway-client-key", "user-agent": "claude-cli/2.1.333 (external, cli)" },
    body: JSON.stringify({ model: "rr-kiro", max_tokens: 64, stream: true, messages: [{ role: "user", content: `${conv}: turn 1` }] }),
  });
  const s = Date.now();
  const res = await messagesPost(request, {});
  const text = await res.text();
  return { status: res.status, text, ms: Date.now() - s, retryAfter: res.headers.get("retry-after") };
}
for (let i = 1; i <= 1; i++) {
  const n = calls.length;
  const r = await send(`c${i}`);
  let message = ""; try { message = JSON.parse(r.text)?.error?.message ?? ""; } catch {}
  out(`OBS   request ${i}: status ${r.status} after ${r.ms} ms, retry-after ${r.retryAfter}, upstream calls ${calls.slice(n).join(" ")}`);
  out(`OBS   request ${i}: ${message || r.text.slice(0, 300)}`);
  check(`request ${i}: every Kiro account (of ${NAMES.length}) answers 429 the whole time: the client hears 429 with a Retry-After`, r.status === 429 && !!r.retryAfter, `status ${r.status}, retry-after ${r.retryAfter}`);
  check(`request ${i}: at most 3 upstream calls per account (${NAMES.length} accounts: at most ${3 * NAMES.length})`, calls.length - n <= 3 * NAMES.length, `${calls.length - n} calls`);
  check(`request ${i}: the answer does not say used up / switched off / without credentials`, !/used up|switched off|without credentials|inactive/.test(message), message);
}
process.exit(failed ? 1 : 0);
