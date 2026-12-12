// ChatGPT Web: the ChatGPT session cookie goes only to ChatGPT's own hosts. The executor now runs
// each turn in a browser seeded with the connection's storage state (images included, so there
// is no separate image download with the cookie any more); the guard is on that state: a cookie
// for another domain, a look-alike domain, or a local-storage origin elsewhere or over plain
// http is refused before any browser starts. A chatgpt.com or openai.com cookie still reaches it.
// Run from the repository root:
//   DATA_DIR=$(mktemp -d) npx tsx --tsconfig tsconfig.json tests/checks/check-w2-cgpt-image-cookie.mts
const { ChatGptWebExecutor } = await import("../../open-sse/executors/chatgpt-web.ts");

let failed = 0;
const check = (name: string, ok: boolean, detail = "") => {
  if (!ok) failed++;
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`);
};

const COOKIE = "made-up-" + "session-cookie";
type Rec = Record<string, unknown>;

const cookie = (domain: string, name = "__Secure-next-auth.session-token") => ({
  name,
  value: COOKIE,
  domain,
  path: "/",
  expires: -1,
  httpOnly: true,
  secure: true,
  sameSite: "Lax",
});

async function run(state: Rec) {
  let sessionInput: Rec | null = null;
  const executor = new ChatGptWebExecutor({
    createSession: async (input) => {
      sessionInput = input as unknown as Rec;
      return {} as never;
    },
    runTurn: async () => ({
      conversationId: "conv-example",
      turnExchangeId: "turn-example",
      text: "ok",
      status: "finished_successfully",
      endTurn: true,
    }),
  });
  const result = await executor.execute({
    model: "gpt-5.5",
    body: { messages: [{ role: "user", content: "draw a cat" }] },
    stream: false,
    credentials: { apiKey: JSON.stringify(state), connectionId: "conn-example" },
    signal: new AbortController().signal,
    log: null,
    clientHeaders: {},
  } as never);
  // A turn that ran comes back as the Response itself; a refused one as an executor result.
  const response: Response = result instanceof Response ? result : result.response;
  return { status: response.status, body: await response.text(), sessionInput };
}

for (const [label, domain] of [
  ["another domain", ".images.example.net"],
  ["look-alike domain", ".chatgpt.com.example.net"],
  ["name ending in chatgpt.com", "evilchatgpt.com"],
] as const) {
  const r = await run({ cookies: [cookie(".chatgpt.com"), cookie(domain, "extra")], origins: [] });
  check(`${label}: refused before a browser starts`, r.sessionInput === null);
  check(`${label}: answered 401`, r.status === 401, `status ${r.status}`);
  check(`${label}: says why`, r.body.includes("foreign cookie domain"), r.body.slice(0, 200));
  check(`${label}: the cookie value is not echoed`, !r.body.includes(COOKIE));
}

for (const [label, origin] of [
  ["another origin", "https://images.example.net"],
  ["look-alike origin", "https://chatgpt.com.example.net"],
  ["plain http origin", "http://chatgpt.com"],
] as const) {
  const r = await run({ cookies: [cookie(".chatgpt.com")], origins: [{ origin, localStorage: [] }] });
  check(`${label}: refused before a browser starts`, r.sessionInput === null);
  check(`${label}: answered 401`, r.status === 401, `status ${r.status}`);
  check(`${label}: says why`, r.body.includes("foreign origin"), r.body.slice(0, 200));
}

{
  const r = await run({
    cookies: [cookie(".chatgpt.com"), cookie("auth.openai.com", "oai-auth")],
    origins: [{ origin: "https://chatgpt.com", localStorage: [{ name: "k", value: "v" }] }],
  });
  const state = (r.sessionInput as Rec | null)?.storageState as
    | { cookies: Array<{ domain: string; value: string }> }
    | undefined;
  check("ChatGPT's own hosts: the turn runs", r.status === 200, `status ${r.status}`);
  check(
    "ChatGPT's own hosts: the browser gets the cookies as given",
    state?.cookies.length === 2 && state.cookies.every((c) => c.value === COOKIE),
    JSON.stringify(state?.cookies.map((c) => c.domain))
  );
}

{
  const r = await run({ cookies: [cookie(".chatgpt.com", "__Host-example")], origins: [] });
  const c = ((r.sessionInput as Rec | null)?.storageState as { cookies: Rec[] } | undefined)
    ?.cookies[0];
  check(
    "a __Host- cookie stays host-only on chatgpt.com",
    c?.domain === "chatgpt.com" && c?.path === "/" && c?.secure === true,
    JSON.stringify(c)
  );
}

console.log(failed === 0 ? "cgpt image cookie: all passed" : `cgpt image cookie: ${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
