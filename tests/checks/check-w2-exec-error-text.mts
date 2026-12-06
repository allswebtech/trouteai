// ChatGPT Web, Blackbox Web and Bedrock: a thrown error's text reaches the client only through
// sanitizeErrorMessage, as the repository rule says. Before, the raw message went into the 502
// body: every line of it, absolute source paths and a bearer value inside it.
// A plain one-line error still reads the same.
// Run from the repository root:
//   DATA_DIR=$(mktemp -d) npx tsx --tsconfig tsconfig.json tests/checks/check-w2-exec-error-text.mts
const { ChatGptWebExecutor, __resetChatGptWebCachesForTesting } =
  await import("../../open-sse/executors/chatgpt-web.ts");
const { __setTlsFetchOverrideForTesting } =
  await import("../../open-sse/services/chatgptTlsClient.ts");
const { BlackboxWebExecutor } = await import("../../open-sse/executors/blackbox-web.ts");
const { BedrockExecutor } = await import("../../open-sse/executors/bedrock.ts");

let failed = 0;
const check = (name: string, ok: boolean, detail = "") => {
  if (!ok) failed++;
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`);
};

const SECRET = "made-up-" + "bearer-value";
const NASTY =
  `upstream refused, Bearer ${SECRET} rejected\n` +
  "    at connect (/srv/example/app/open-sse/services/x.ts:10:5)";
const PLAIN = "connect ECONNREFUSED";

const isClean = (body: string) =>
  !body.includes(SECRET) && !body.includes("/srv/example") && !body.includes("    at ");

async function chatgpt(failAt: "session" | "sentinel" | "conversation", message: string) {
  __resetChatGptWebCachesForTesting();
  __setTlsFetchOverrideForTesting(async (url: string) => {
    const reply = (text: string) => ({ status: 200, headers: new Headers(), text, body: null });
    if (url.endsWith("/api/auth/session")) {
      if (failAt === "session") throw new Error(message);
      return reply(
        JSON.stringify({
          accessToken: "made-up-" + "access-value",
          expires: new Date(Date.now() + 3_600_000).toISOString(),
          user: { id: "user-example" },
        })
      );
    }
    if (url.includes("/sentinel/chat-requirements")) {
      if (failAt === "sentinel") throw new Error(message);
      return reply("{}");
    }
    if (url.endsWith("/backend-api/f/conversation")) throw new Error(message);
    if (url === "https://chatgpt.com/") return reply("<html></html>");
    return reply("{}");
  });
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
  __setTlsFetchOverrideForTesting(null);
  return { status: response.status, body: await response.text() };
}

for (const failAt of ["session", "sentinel", "conversation"] as const) {
  const nasty = await chatgpt(failAt, NASTY);
  check(`chatgpt-web ${failAt}: 502`, nasty.status === 502, `status ${nasty.status}`);
  check(
    `chatgpt-web ${failAt}: error text sanitized`,
    isClean(nasty.body),
    nasty.body.slice(0, 200)
  );
  const plain = await chatgpt(failAt, PLAIN);
  check(`chatgpt-web ${failAt}: a plain error reads the same`, plain.body.includes(PLAIN));
}

async function blackbox(message: string) {
  globalThis.fetch = (async (input: string | URL | Request) => {
    const url = String(input instanceof Request ? input.url : input);
    if (url.endsWith("/api/auth/session")) return Response.json({});
    throw new Error(message);
  }) as typeof fetch;
  const executor = new BlackboxWebExecutor();
  const { response } = await executor.execute({
    model: "blackboxai",
    body: { messages: [{ role: "user", content: "question" }] },
    stream: false,
    credentials: { apiKey: "made-up-" + "session-value" },
    signal: new AbortController().signal,
    log: null,
  } as never);
  return { status: response.status, body: await response.text() };
}

{
  const nasty = await blackbox(NASTY);
  check("blackbox-web: 502", nasty.status === 502, `status ${nasty.status}`);
  check("blackbox-web: error text sanitized", isClean(nasty.body), nasty.body.slice(0, 200));
  const plain = await blackbox(PLAIN);
  check("blackbox-web: a plain error reads the same", plain.body.includes(PLAIN));
}

async function bedrock(message: string) {
  const executor = new BedrockExecutor(() => ({
    async send() {
      const error = new Error(message);
      error.name = "ExampleError";
      throw error;
    },
  }));
  const { response } = await executor.execute({
    model: "made-up.model-v1",
    body: { messages: [{ role: "user", content: "hi" }] },
    stream: false,
    credentials: { apiKey: "made-up-" + "bedrock-value" },
    signal: null,
    log: null,
  });
  return { status: response.status, body: await response.text() };
}

{
  const nasty = await bedrock(NASTY);
  check("bedrock: 502", nasty.status === 502, `status ${nasty.status}`);
  check("bedrock: error text sanitized", isClean(nasty.body), nasty.body.slice(0, 200));
  const plain = await bedrock(PLAIN);
  check("bedrock: a plain error reads the same", plain.body.includes(`"message":"${PLAIN}"`));
}

console.log(failed === 0 ? "exec error text: all passed" : `exec error text: ${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
