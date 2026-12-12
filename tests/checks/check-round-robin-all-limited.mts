// Round-robin, every account rate limited: the all-cooling wait, the skip tally and chat.ts
// (the 503 -> 429 + Retry-After rewrite): every account of a round-robin combo answers 429 with a
// short Retry-After for longer than the wait budget. Through the real request path (Messages
// route, chat.ts, combo, single-model layer, throwaway database); only the upstream fetch is a
// stand-in. What must hold: the client hears a 429 with a Retry-After (a rate limit it can wait
// for), never a 503 that says the accounts are used up / switched off / without credentials.
import { POST as messagesPost } from "../../src/app/api/v1/messages/route.ts";
import { createProviderConnection } from "../../src/lib/db/providers.ts";
import { createCombo } from "../../src/lib/db/combos.ts";
import { createApiKey } from "../../src/lib/db/apiKeys.ts";

// The /v1 routes check the client's key themselves (an in-process call has no authz proxy
// in front), so the requests carry a real key of the throwaway database.
process.env.API_KEY_SECRET ||= "fake-check-secret-0000000000000000";
const CLIENT_KEY = ((await createApiKey("check client", "check-machine")) as { key: string }).key;

let failed = 0;
const out = (s: string) => process.stdout.write(s + "\n");
const check = (name: string, ok: boolean, detail = "") => {
  if (!ok) failed++;
  out(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`);
};
const lines: string[] = [];
for (const level of ["log", "info", "debug", "warn", "error"] as const) {
  console[level] = (...a: unknown[]) => {
    const s = a.map((x) => (typeof x === "string" ? x : JSON.stringify(x))).join(" ");
    if (/COMBO-RR|COMBO\]|cooling|Waiting|Waited/.test(s)) lines.push(s.slice(0, 260));
  };
}
const KEY = { alpha: "sk-ant-api03-fake-alpha-0000", bravo: "sk-ant-api03-fake-bravo-0000" };
const RETRY_AFTER = Number(process.env.CHECK_RETRY_AFTER || "2");
const t0 = Date.now();
const calls: Array<{ account: string; at: number }> = [];
globalThis.fetch = (async (input: unknown, init: { headers?: any; body?: string } = {}) => {
  const url = String(input instanceof Request ? input.url : input);
  if (!(url.startsWith("https://api.anthropic.com/") && /\/v1\/messages(\?|$)/.test(url))) {
    return new Response("{}", { status: 404 });
  }
  const headers = new Headers(init.headers || {});
  const key = headers.get("x-api-key");
  calls.push({ account: key === KEY.alpha ? "alpha" : key === KEY.bravo ? "bravo" : "other", at: Date.now() - t0 });
  return new Response(
    JSON.stringify({ type: "error", error: { type: "rate_limit_error", message: "This request would exceed your account's rate limit. Please try again later." } }),
    { status: 429, headers: { "content-type": "application/json", "retry-after": String(RETRY_AFTER), "request-id": "req_fake" } }
  );
}) as never;

const alpha: any = await createProviderConnection({ provider: "anthropic", authType: "apikey", name: "alpha", apiKey: KEY.alpha, isActive: true });
const bravo: any = await createProviderConnection({ provider: "anthropic", authType: "apikey", name: "bravo", apiKey: KEY.bravo, isActive: true });
const step = (id: string) => ({ kind: "model", model: "anthropic/claude-sonnet-5", providerId: "anthropic", connectionId: id });
await createCombo({ name: "rr-two", strategy: "round-robin", models: [step(alpha.id), step(bravo.id)] });

async function send(conv: string) {
  const request = new Request("http://localhost/v1/messages", {
    method: "POST",
    headers: { "content-type": "application/json", "anthropic-version": "2023-06-01", authorization: `Bearer ${CLIENT_KEY}`, "user-agent": "claude-cli/2.1.333 (external, cli)" },
    body: JSON.stringify({ model: "rr-two", max_tokens: 64, stream: false, messages: [{ role: "user", content: `${conv}: turn 1` }] }),
  });
  const s = Date.now();
  const res = await messagesPost(request, {});
  const text = await res.text();
  return { status: res.status, text, ms: Date.now() - s, retryAfter: res.headers.get("retry-after"), shouldRetry: res.headers.get("x-should-retry") };
}
const N = Number(process.env.CHECK_REQUESTS || "2");
for (let i = 1; i <= N; i++) {
  const before = calls.length;
  const r = await send(`c${i}`);
  let message = "";
  try { message = JSON.parse(r.text)?.error?.message ?? ""; } catch {}
  out(`OBS   request ${i}: status ${r.status} after ${r.ms} ms, retry-after ${r.retryAfter}, x-should-retry ${r.shouldRetry}, upstream calls ${calls.slice(before).map((c) => `${c.account}@${c.at}`).join(" ")}`);
  out(`OBS   request ${i}: message: ${message || r.text.slice(0, 300)}`);
  check(`request ${i}: every account rate limited (429, Retry-After ${RETRY_AFTER} s) for the whole time: the client hears 429 with a Retry-After`,
    r.status === 429 && !!r.retryAfter, `status ${r.status}, retry-after ${r.retryAfter}`);
  check(`request ${i}: at most 3 upstream calls per account (2 accounts: at most 6)`, calls.length - before <= 6, `${calls.length - before} calls`);
  check(`request ${i}: the answer does not say the accounts are used up, switched off or without credentials`,
    !/used up|switched off|without credentials|inactive/.test(message), message);
}
for (const l of lines.slice(0, 80)) out(`LOG   ${l}`);
process.exit(failed ? 1 : 0);
