// ChatGPT Web: a cached access token expires after five minutes even when the session answer
// carries an `expires` value that is not a date. Before, that value made the expiry NaN, and a
// NaN expiry never ran out, so the token stayed cached for the life of the process.
// A valid `expires` still caps the cache at five minutes, and a second request inside that
// time still reuses the token.
// Run from the repository root:
//   DATA_DIR=$(mktemp -d) npx tsx --tsconfig tsconfig.json tests/checks/check-w2-cgpt-token-expiry.mts
const { ChatGptWebExecutor, __resetChatGptWebCachesForTesting } =
  await import("../../open-sse/executors/chatgpt-web.ts");
const { __setTlsFetchOverrideForTesting } =
  await import("../../open-sse/services/chatgptTlsClient.ts");

let failed = 0;
const check = (name: string, ok: boolean, detail = "") => {
  if (!ok) failed++;
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`);
};

const realNow = Date.now;
let offsetMs = 0;
Date.now = () => realNow() + offsetMs;

let sessionCalls = 0;
let expiresValue: unknown = "";

__setTlsFetchOverrideForTesting(async (url: string) => {
  const reply = (text: string) => ({ status: 200, headers: new Headers(), text, body: null });
  if (url.endsWith("/api/auth/session")) {
    sessionCalls++;
    return reply(
      JSON.stringify({
        accessToken: "made-up-" + "access-value",
        expires: expiresValue,
        user: { id: "user-example" },
      })
    );
  }
  if (url.endsWith("/backend-api/f/conversation")) {
    const event = {
      message: {
        id: "m1",
        author: { role: "assistant" },
        content: { content_type: "text", parts: ["ok"] },
        status: "finished_successfully",
      },
    };
    return reply(`data: ${JSON.stringify(event)}\n\ndata: [DONE]\n\n`);
  }
  if (url === "https://chatgpt.com/") return reply("<html></html>");
  return reply("{}");
});

async function ask() {
  const executor = new ChatGptWebExecutor();
  const { response } = await executor.execute({
    model: "gpt-5.5",
    body: { messages: [{ role: "user", content: "hello" }] },
    stream: false,
    credentials: { apiKey: "made-up-" + "session-cookie" },
    signal: new AbortController().signal,
    log: null,
    clientHeaders: {},
  } as never);
  return response.status;
}

for (const [label, value] of [
  ["expires not a date", "not-a-date"],
  ["expires a valid date far ahead", new Date(realNow() + 86_400_000).toISOString()],
] as const) {
  __resetChatGptWebCachesForTesting();
  sessionCalls = 0;
  offsetMs = 0;
  expiresValue = value;
  const first = await ask();
  offsetMs = 60_000;
  await ask();
  check(`${label}: answers`, first === 200, `status ${first}`);
  check(`${label}: a second request within a minute reuses the token`, sessionCalls === 1);
  offsetMs = 6 * 60_000;
  await ask();
  check(
    `${label}: after six minutes the session is asked again`,
    sessionCalls === 2,
    `session calls ${sessionCalls}`
  );
}

Date.now = realNow;
__setTlsFetchOverrideForTesting(null);
console.log(failed === 0 ? "cgpt token expiry: all passed" : `cgpt token expiry: ${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
