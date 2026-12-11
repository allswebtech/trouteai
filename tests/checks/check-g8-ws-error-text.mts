// The WebSocket bridges never send a raw error message to the client (AGENTS.md: error answers
// never carry a raw err.message). A failed call inside the server (a refused connection, a proxy
// address with a password, a path) reaches the client only as a fixed, generic text.
// In-process with a fake socket and a fetch that fails; no server, no network. From the root:
//   DATA_DIR=$(mktemp -d) npx tsx --tsconfig tsconfig.json tests/checks/check-g8-ws-error-text.mts
import { EventEmitter } from "node:events";

const write = (line: string) => process.stdout.write(line + "\n");
for (const k of ["log", "info", "warn", "debug", "error"] as const) console[k] = () => {};
let failed = 0;
const check = (name: string, ok: boolean, detail = "") => {
  if (!ok) failed++;
  write(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`);
};

const { createTrouteaiWsBridge } = await import("../../scripts/dev/v1-ws-bridge.mjs");
const { createResponsesWsProxy } = await import("../../scripts/dev/responses-ws-proxy.mjs");

// A detail that must never reach the client: an address with a password and a server path.
const SECRET_WORD = ["pass", "word9"].join("");
const DETAIL = `connect ECONNREFUSED http://user:${SECRET_WORD}@proxy.example:3128 /srv/gateway/data`;
const leaks = (text: string) => text.includes(SECRET_WORD) || text.includes("/srv/gateway");

function fakeSocket() {
  const s = new EventEmitter() as EventEmitter & Record<string, any>;
  s.written = "";
  s.writable = true;
  s.destroyed = false;
  s.write = (d: unknown) => {
    s.written += Buffer.isBuffer(d) ? d.toString("latin1") : String(d);
    return true;
  };
  s.end = (d?: unknown) => {
    if (d) s.write(d);
    s.writable = false;
  };
  s.destroy = () => {
    s.destroyed = true;
  };
  s.setNoDelay = () => {};
  s.unshift = () => {};
  return s;
}

const upgradeReq = (url: string) => ({
  url,
  headers: {
    host: "127.0.0.1",
    upgrade: "websocket",
    "sec-websocket-key": "dGhlIHNhbXBsZSBub25jZQ==",
  },
  socket: { remoteAddress: "127.0.0.1" },
});

function maskedText(text: string) {
  const payload = Buffer.from(text);
  const header =
    payload.length < 126
      ? Buffer.from([0x81, 0x80 | payload.length])
      : Buffer.from([0x81, 0x80 | 126, payload.length >> 8, payload.length & 0xff]);
  return Buffer.concat([header, Buffer.alloc(4), payload]);
}

const tick = () => new Promise((r) => setTimeout(r, 30));
const fails = async () => {
  throw new Error(DETAIL);
};

// v1: the handshake call fails (v1-ws-bridge.mjs handleUpgrade catch).
let socket = fakeSocket();
await createTrouteaiWsBridge({ baseUrl: "http://127.0.0.1:20999", fetchImpl: fails }).handleUpgrade(
  upgradeReq("/v1/ws") as never,
  socket as never,
  Buffer.alloc(0)
);
check(
  "v1: a failed handshake answers 500",
  socket.written.startsWith("HTTP/1.1 500"),
  socket.written.split("\r\n")[0]
);
check(
  "v1: without the raw error text",
  !leaks(socket.written),
  socket.written.split("\r\n\r\n")[1] || ""
);

// v1: a request of an open session fails (handleMessage catch).
socket = fakeSocket();
const v1 = createTrouteaiWsBridge({
  baseUrl: "http://127.0.0.1:20999",
  fetchImpl: async (_input: unknown, init: { method?: string } = {}) => {
    if (init.method === "POST") throw new Error(DETAIL);
    return Response.json({ ok: true, originChecked: true, path: "/v1/ws" });
  },
});
await v1.handleUpgrade(upgradeReq("/v1/ws") as never, socket as never, Buffer.alloc(0));
socket.emit(
  "data",
  maskedText(
    JSON.stringify({ type: "request", id: "r1", endpoint: "/v1/messages", payload: { model: "m" } })
  )
);
await tick();
const errorLine =
  socket.written.split("\n").find((l: string) => l.includes("response.error")) || "";
check(
  "v1: a failed request answers response.error",
  errorLine.includes("request_failed"),
  errorLine.slice(-120)
);
check("v1: without the raw error text", !leaks(socket.written), errorLine.slice(-120));
socket.emit("close");

// Responses proxy: the authenticate call fails (handleUpgrade catch).
socket = fakeSocket();
const sec = ["s", "e", "c"].join("");
await createResponsesWsProxy({
  baseUrl: "http://127.0.0.1:20999",
  bridgeSecret: sec,
  fetchImpl: fails,
  wsFactory: async () => ({ send() {}, close() {} }),
}).handleUpgrade(upgradeReq("/v1/responses") as never, socket as never, Buffer.alloc(0));
check(
  "responses: a failed handshake answers 500",
  socket.written.startsWith("HTTP/1.1 500"),
  socket.written.split("\r\n")[0]
);
check(
  "responses: without the raw error text",
  !leaks(socket.written),
  socket.written.split("\r\n\r\n")[1] || ""
);

// Responses proxy: the upstream connection fails (forwardClientMessage catch).
socket = fakeSocket();
await createResponsesWsProxy({
  baseUrl: "http://127.0.0.1:20999",
  bridgeSecret: sec,
  fetchImpl: async () =>
    Response.json({ ok: true, upstreamUrl: "wss://upstream.example/x", response: { model: "m" } }),
  wsFactory: fails,
}).handleUpgrade(upgradeReq("/v1/responses") as never, socket as never, Buffer.alloc(0));
socket.emit(
  "data",
  maskedText(JSON.stringify({ type: "response.create", response: { model: "m" } }))
);
await tick();
const failure = socket.written.split("\n").find((l: string) => l.includes("response.failed")) || "";
check(
  "responses: a failed upstream connect answers response.failed",
  failure.includes("upstream_websocket_connect_failed"),
  failure.slice(-140)
);
check("responses: without the raw error text", !leaks(socket.written), failure.slice(-140));

// Responses proxy: a refusal of the app's own prepare step keeps its own client message.
socket = fakeSocket();
let calls = 0;
await createResponsesWsProxy({
  baseUrl: "http://127.0.0.1:20999",
  bridgeSecret: sec,
  fetchImpl: async () =>
    ++calls === 1
      ? Response.json({ ok: true })
      : Response.json(
          { error: { code: "model_not_allowed", message: "Model not allowed for this key" } },
          { status: 403 }
        ),
  wsFactory: async () => ({ send() {}, close() {} }),
}).handleUpgrade(upgradeReq("/v1/responses") as never, socket as never, Buffer.alloc(0));
socket.emit(
  "data",
  maskedText(JSON.stringify({ type: "response.create", response: { model: "m" } }))
);
await tick();
const refusal = socket.written.split("\n").find((l: string) => l.includes("response.failed")) || "";
check(
  "responses: the app's own refusal text still reaches the client",
  refusal.includes("model_not_allowed") && refusal.includes("Model not allowed for this key"),
  refusal.slice(-140)
);

// Responses proxy: the upstream socket reports an error after it opened (upstream.onerror).
socket = fakeSocket();
let upstreamRef: any = null;
await createResponsesWsProxy({
  baseUrl: "http://127.0.0.1:20999",
  bridgeSecret: sec,
  fetchImpl: async () =>
    Response.json({ ok: true, upstreamUrl: "wss://upstream.example/x", response: { model: "m" } }),
  wsFactory: async () => (upstreamRef = { send() {}, close() {} }),
}).handleUpgrade(upgradeReq("/v1/responses") as never, socket as never, Buffer.alloc(0));
socket.emit(
  "data",
  maskedText(JSON.stringify({ type: "response.create", response: { model: "m" } }))
);
await tick();
upstreamRef?.onerror?.({ message: DETAIL });
await tick();
const upErr =
  socket.written.split("\n").find((l: string) => l.includes("upstream_websocket_error")) || "";
check(
  "responses: an upstream socket error answers upstream_websocket_error",
  upErr.length > 0,
  upErr.slice(-140)
);
check("responses: without the raw error text", !leaks(upErr), upErr.slice(-140));
socket.emit("close");

process.exit(failed > 0 ? 1 : 0);
