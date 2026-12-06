// Blackbox Web: a normal answer that talks about rate limits, logins or upgrades stays an
// answer. The in-band error check searched the whole answer, so an explanation of rate
// limiting came back as a 429 (and the account was cooled down as rate limited). A short
// in-band error message from Blackbox is still turned into its error status.
// Run from the repository root:
//   DATA_DIR=$(mktemp -d) npx tsx --tsconfig tsconfig.json tests/checks/check-w2-blackbox-inband.mts
const { BlackboxWebExecutor } = await import("../../open-sse/executors/blackbox-web.ts");

let failed = 0;
const check = (name: string, ok: boolean, detail = "") => {
  if (!ok) failed++;
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`);
};

let answerText = "";
globalThis.fetch = (async (input: string | URL | Request) => {
  const url = String(input instanceof Request ? input.url : input);
  if (url.endsWith("/api/auth/session")) return Response.json({});
  if (url.endsWith("/api/chat")) {
    return new Response(answerText, { status: 200, headers: { "Content-Type": "text/plain" } });
  }
  return new Response("not found", { status: 404 });
}) as typeof fetch;

async function ask(text: string) {
  answerText = text;
  const executor = new BlackboxWebExecutor();
  const { response } = await executor.execute({
    model: "blackboxai",
    body: { messages: [{ role: "user", content: "question" }] },
    stream: false,
    credentials: { apiKey: "made-up-" + "session-value" },
    signal: new AbortController().signal,
    log: null,
  } as never);
  const json = await response.json();
  return { status: response.status, json };
}

const longAnswers: Array<[string, string]> = [
  [
    "rate limit explanation",
    "To protect the API, add a rate limit middleware. " +
      "When a client sends too many requests, answer 429 and set Retry-After. ".repeat(4) +
      "Here is an example with express-rate-limit:\n\n```js\napp.use(rateLimit({ windowMs: 60000, max: 100 }));\n```",
  ],
  [
    "login page explanation",
    "The page shows 'Please login' when the session cookie is missing. " +
      "Check the middleware that redirects to the sign-in route and keep the cookie path at '/'. ".repeat(
        4
      ),
  ],
  [
    "upgrade explanation",
    "To move to React 19, please upgrade react and react-dom together, then run the codemod. " +
      "Read the release notes for removed APIs before you change the lock file. ".repeat(4),
  ],
];

for (const [label, text] of longAnswers) {
  const { status, json } = await ask(text);
  check(`${label}: stays an answer (200)`, status === 200, `status ${status}`);
  check(`${label}: content kept`, json?.choices?.[0]?.message?.content === text.trim());
}

for (const [label, text, expected] of [
  ["short rate-limit message", "Rate limit exceeded. Too many requests, try again later.", 429],
  ["short upgrade message", "You are not upgraded. Please upgrade to a premium plan.", 402],
  ["short login message", "Please login to continue.", 401],
] as const) {
  const { status } = await ask(text);
  check(`${label}: still turned into ${expected}`, status === expected, `status ${status}`);
}

{
  const { status, json } = await ask("Hello! How can I help you today?");
  check("plain answer: 200", status === 200);
  check(
    "plain answer: content kept",
    json?.choices?.[0]?.message?.content === "Hello! How can I help you today?"
  );
}

console.log(failed === 0 ? "blackbox inband: all passed" : `blackbox inband: ${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
