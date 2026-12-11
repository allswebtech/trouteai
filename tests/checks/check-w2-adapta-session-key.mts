// Adapta Web: each account's cached Clerk session belongs to that account only. The cache key
// was the first 32 characters of the __client JWT, which is the JWT header that every Clerk
// token of the same instance shares, so a second account was sent with the first account's
// session. A second request of the same account still uses its cached session.
// Run from the repository root:
//   DATA_DIR=$(mktemp -d) npx tsx --tsconfig tsconfig.json tests/checks/check-w2-adapta-session-key.mts
const { AdaptaWebExecutor } = await import("../../open-sse/executors/adapta-web.ts");

let failed = 0;
const check = (name: string, ok: boolean, detail = "") => {
  if (!ok) failed++;
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`);
};

const b64url = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");
// Made-up Clerk-shaped tokens: same header, different payloads.
const header = b64url({ alg: "RS256", kid: "ins_example", typ: "JWT" });
const clientJwt = (sub: string) => `${header}.${b64url({ sub })}.${"sig-" + sub}`;
// One expiry for the whole run, so the token the fake Clerk issues and the one a comparison
// expects are the same string even when a second ticks over between them.
const sessionExp = Math.floor(Date.now() / 1000) + 3600;
const sessionJwtFor = (sub: string) =>
  `${header}.${b64url({ sub, exp: sessionExp })}.${"sig-session-" + sub}`;

const streamAuth: string[] = [];
let clerkCalls = 0;
globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
  const url = String(input instanceof Request ? input.url : input);
  const headers = new Headers(init?.headers);
  const cookie = headers.get("cookie") || "";
  const sub = cookie.includes(clientJwt("alpha")) ? "alpha" : "shop";
  if (url.endsWith("/v1/client")) {
    clerkCalls++;
    return Response.json({ response: { sessions: [{ id: `sess_${sub}`, status: "active" }] } });
  }
  if (url.includes("/v1/client/sessions/")) {
    clerkCalls++;
    return Response.json({ jwt: sessionJwtFor(sub) });
  }
  if (url.endsWith("/api/chat/stream/v1")) {
    streamAuth.push(headers.get("authorization") || "");
    const events = [{ type: "text-delta", id: "t1", delta: "hello" }, { type: "done" }];
    return new Response(events.map((e) => `data: ${JSON.stringify(e)}\n`).join(""), {
      status: 200,
      headers: { "Content-Type": "text/event-stream" },
    });
  }
  return new Response("not found", { status: 404 });
}) as typeof fetch;

async function ask(sub: string) {
  const executor = new AdaptaWebExecutor();
  const { response } = await executor.execute({
    model: "adapta-one",
    body: { messages: [{ role: "user", content: "hi" }] },
    stream: false,
    credentials: { apiKey: clientJwt(sub) },
    signal: new AbortController().signal,
    log: null,
  } as never);
  return response.json();
}

await ask("alpha");
await ask("shop");
check(
  "the first account is sent with its own session",
  streamAuth[0] === `Bearer ${sessionJwtFor("alpha")}`
);
check(
  "a second account is sent with its own session, not the first one's",
  streamAuth[1] === `Bearer ${sessionJwtFor("shop")}`,
  streamAuth[1] === `Bearer ${sessionJwtFor("alpha")}` ? "got the first account's session" : ""
);

const before = clerkCalls;
const answer = await ask("alpha");
check("the same account reuses its cached session (no new Clerk call)", clerkCalls === before);
check(
  "the same account is still sent with its own session",
  streamAuth[2] === `Bearer ${sessionJwtFor("alpha")}`
);
check("the answer comes back", answer?.choices?.[0]?.message?.content === "hello");

console.log(
  failed === 0 ? "adapta session key: all passed" : `adapta session key: ${failed} failed`
);
process.exit(failed === 0 ? 0 : 1);
