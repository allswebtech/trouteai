// Meta AI (Muse Spark): a socket the upstream refuses with 401 reaches the client as 401 with
// the advice to re-paste the ecto_1_sess cookie, instead of a bare 502 "connection error". Other
// refusals stay 502. A local server answers the socket handshake; the real ws client reports the
// refusal as it would for Meta's gateway.
// Run from the repository root:
//   DATA_DIR=$(mktemp -d) npx tsx --tsconfig tsconfig.json tests/checks/check-w2-muse-ws-status.mts
import http from "node:http";
import type { AddressInfo } from "node:net";
import WebSocket from "ws";

process.on("warning", () => {});

const {
  MuseSparkWebExecutor,
  __setMuseSparkWebSocketForTesting,
  __setMuseSparkFreshTokenFetcherForTesting,
} = await import("../../open-sse/executors/muse-spark-web.ts");

let failed = 0;
const check = (name: string, ok: boolean, detail = "") => {
  if (!ok) failed++;
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`);
};

// The steps before the socket answer as a working session would: the two GraphQL calls, and the
// fresh token a real browser reads from the meta.ai page (no browser starts here).
__setMuseSparkFreshTokenFetcherForTesting(async () => ({
  ok: true,
  token: "ecto1:" + "made-up-fresh-value",
}));
globalThis.fetch = (async () =>
  new Response(JSON.stringify({ data: {} }), {
    status: 200,
    headers: { "content-type": "application/json" },
  })) as typeof fetch;

let handshakeStatus = 401;
const server = http.createServer((_req, res) => {
  res.writeHead(404);
  res.end();
});
server.on("upgrade", (_req, socket) => {
  socket.end(
    `HTTP/1.1 ${handshakeStatus} Refused\r\nContent-Length: 0\r\nConnection: close\r\n\r\n`
  );
});
await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
const port = (server.address() as AddressInfo).port;

class LocalWebSocket extends WebSocket {
  constructor(_url: string, options?: WebSocket.ClientOptions) {
    super(`ws://127.0.0.1:${port}/ws/clippy`, options);
  }
}
const restoreWs = __setMuseSparkWebSocketForTesting(LocalWebSocket as unknown as typeof WebSocket);

async function runMuse(): Promise<{ status: number; text: string }> {
  const executor = new MuseSparkWebExecutor();
  const result = await executor.execute({
    model: "muse-spark",
    body: { messages: [{ role: "user", content: "hello there" }] },
    stream: false,
    credentials: { apiKey: "ecto_1_sess=made-up; auth=" + "ecto1:" + "made-up-value" },
    signal: null,
  } as never);
  return { status: result.response.status, text: await result.response.text() };
}

handshakeStatus = 401;
{
  const { status, text } = await runMuse();
  check(
    "a socket refused with 401 reaches the client as 401",
    status === 401,
    `got ${status}: ${text.slice(0, 160)}`
  );
  check("the 401 names the cookie to re-paste", text.includes("ecto_1_sess"), text.slice(0, 160));
}

handshakeStatus = 500;
{
  const { status } = await runMuse();
  check("a socket refused with 500 stays 502", status === 502, `got ${status}`);
}

restoreWs();
__setMuseSparkFreshTokenFetcherForTesting(undefined);
await new Promise<void>((resolve) => server.close(() => resolve()));

if (failed > 0) process.exitCode = 1;
