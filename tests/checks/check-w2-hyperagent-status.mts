// HyperAgent keeps the upstream's refusal: a usage limit (429) or an outage (503) while a thread
// is made or set up reaches the client with that status, instead of a 401 that tells the user
// to re-paste a cookie that still works. A refused cookie stays 401 and a working answer stays
// as it was.
// Run from the repository root:
//   DATA_DIR=$(mktemp -d) npx tsx --tsconfig tsconfig.json tests/checks/check-w2-hyperagent-status.mts
process.on("warning", () => {});

const { HyperAgentExecutor } = await import("../../open-sse/executors/hyperagent.ts");

let failed = 0;
const check = (name: string, ok: boolean, detail = "") => {
  if (!ok) failed++;
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`);
};

type Route = (method: string, path: string) => Response;
let route: Route = () => new Response("", { status: 500 });
globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
  const url = new URL(String(input instanceof Request ? input.url : input));
  return route(String(init?.method || "GET").toUpperCase(), url.pathname);
}) as typeof fetch;

const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

async function runHyperAgent(): Promise<{ status: number; text: string }> {
  const executor = new HyperAgentExecutor();
  const result = await executor.execute({
    model: "sonnet",
    body: { messages: [{ role: "user", content: "hello there" }] },
    stream: false,
    credentials: { apiKey: "session=made-up-value" },
    signal: null,
  } as never);
  return { status: result.response.status, text: await result.response.text() };
}

// A usage limit while the thread is made
route = (method, path) => {
  if (path === "/api/threads" && method === "POST") return json(429, { error: "slow down" });
  if (path === "/threads/new") return new Response("slow down", { status: 429 });
  return json(500, {});
};
{
  const { status, text } = await runHyperAgent();
  check(
    "a 429 while the thread is made reaches the client as 429",
    status === 429,
    `got ${status}: ${text.slice(0, 120)}`
  );
}

// An outage while the thread is made
route = (method, path) => {
  if (path === "/api/threads" && method === "POST") return json(503, {});
  if (path === "/threads/new") return new Response("down", { status: 503 });
  return json(500, {});
};
{
  const { status } = await runHyperAgent();
  check("a 503 while the thread is made reaches the client as 503", status === 503, `got ${status}`);
}

// A usage limit while the thread is set up
const threadId = "cm" + "a1b2c3d4e5f6g7h8i9j0k1l2";
route = (method, path) => {
  if (path === "/api/threads" && method === "POST") return json(200, { id: threadId });
  if (path === `/api/threads/${threadId}` && method === "PATCH") return json(429, { error: "limit" });
  return json(500, {});
};
{
  const { status } = await runHyperAgent();
  check("a 429 while the thread is set up reaches the client as 429", status === 429, `got ${status}`);
}

// A refused cookie stays a 401
route = (method, path) => {
  if (path === "/api/threads" && method === "POST") return json(401, { error: "unauthorized" });
  if (path === "/threads/new") return new Response("", { status: 401 });
  return json(500, {});
};
{
  const { status } = await runHyperAgent();
  check("a 401 while the thread is made stays 401", status === 401, `got ${status}`);
}

// A refused set-up that is not a limit or an outage stays 502
route = (method, path) => {
  if (path === "/api/threads" && method === "POST") return json(200, { id: threadId });
  if (path === `/api/threads/${threadId}` && method === "PATCH") return json(400, { error: "bad" });
  return json(500, {});
};
{
  const { status } = await runHyperAgent();
  check("a 400 while the thread is set up stays 502", status === 502, `got ${status}`);
}

// A working answer is unchanged
route = (method, path) => {
  if (path === "/api/threads" && method === "POST") return json(200, { id: threadId });
  if (path === `/api/threads/${threadId}` && method === "PATCH") return json(200, {});
  if (path === `/api/threads/${threadId}/chat` && method === "POST") {
    return new Response(
      'data: {"type":"session_start","sessionId":"s1"}\n\ndata: {"type":"text","content":"hi back"}\n\ndata: [DONE]\n\n',
      { status: 200, headers: { "content-type": "text/event-stream" } }
    );
  }
  return json(500, {});
};
{
  const { status, text } = await runHyperAgent();
  let content = "";
  try {
    content = JSON.parse(text).choices[0].message.content;
  } catch {
    /* stays empty */
  }
  check(
    "a working answer is 200 with its text",
    status === 200 && content === "hi back",
    `got ${status} ${content}`
  );
}

if (failed > 0) process.exitCode = 1;
