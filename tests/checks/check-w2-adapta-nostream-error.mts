// Adapta Web without streaming: an error event from Adapta makes the answer an error (502).
// Before, the collector read only text-delta events, so a failed answer came back as 200 with
// the text so far and finish_reason "stop". A normal answer still comes back as 200.
// Run from the repository root:
//   DATA_DIR=$(mktemp -d) npx tsx --tsconfig tsconfig.json tests/checks/check-w2-adapta-nostream-error.mts
const { AdaptaWebExecutor } = await import("../../open-sse/executors/adapta-web.ts");

let failed = 0;
const check = (name: string, ok: boolean, detail = "") => {
  if (!ok) failed++;
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`);
};

const b64url = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");
const header = b64url({ alg: "RS256", typ: "JWT" });
const clientJwt = `${header}.${b64url({ sub: "shop" })}.${"sig-" + "shop"}`;
const sessionJwt = `${header}.${b64url({ sub: "shop", exp: Math.floor(Date.now() / 1000) + 3600 })}.${"sig-" + "session"}`;

let streamEvents: unknown[] = [];
globalThis.fetch = (async (input: string | URL | Request) => {
  const url = String(input instanceof Request ? input.url : input);
  if (url.endsWith("/v1/client")) {
    return Response.json({ response: { sessions: [{ id: "sess_shop", status: "active" }] } });
  }
  if (url.includes("/v1/client/sessions/")) return Response.json({ jwt: sessionJwt });
  if (url.endsWith("/api/chat/stream/v1")) {
    const text = streamEvents.map((e) => `data: ${JSON.stringify(e)}\n`).join("");
    return new Response(text, { status: 200, headers: { "Content-Type": "text/event-stream" } });
  }
  return new Response("not found", { status: 404 });
}) as typeof fetch;

async function ask(events: unknown[], tools = false) {
  streamEvents = events;
  const executor = new AdaptaWebExecutor();
  const { response } = await executor.execute({
    model: "adapta-one",
    body: {
      messages: [{ role: "user", content: "hi" }],
      ...(tools
        ? {
            tools: [
              {
                type: "function",
                function: { name: "read_file", parameters: { type: "object", properties: {} } },
              },
            ],
          }
        : {}),
    },
    stream: false,
    credentials: { apiKey: clientJwt },
    signal: new AbortController().signal,
    log: null,
  } as never);
  return { status: response.status, json: await response.json() };
}

for (const tools of [false, true]) {
  const label = tools ? "with tools" : "plain";
  const { status, json } = await ask(
    [
      { type: "text-delta", id: "t1", delta: "Half of an ans" },
      { type: "error", errorText: "Model overloaded" },
    ],
    tools
  );
  check(`${label}: an error event is not a 200`, status === 502, `status ${status}`);
  check(
    `${label}: the error message is kept`,
    String(json?.error?.message || "").includes("Model overloaded"),
    JSON.stringify(json).slice(0, 160)
  );
}

{
  const { status, json } = await ask([
    { type: "text-delta", id: "quick-response", delta: "Loading" },
    { type: "text-delta", id: "t1", delta: "A whole answer." },
    { type: "done" },
  ]);
  check("normal answer: 200", status === 200, `status ${status}`);
  check("normal answer: content kept", json?.choices?.[0]?.message?.content === "A whole answer.");
  check("normal answer: finish_reason stop", json?.choices?.[0]?.finish_reason === "stop");
}

console.log(
  failed === 0 ? "adapta nostream error: all passed" : `adapta nostream error: ${failed} failed`
);
process.exit(failed === 0 ? 0 : 1);
