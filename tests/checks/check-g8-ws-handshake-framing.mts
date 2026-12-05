// A refused /v1/ws handshake (no key, a wrong key, a blocked address) answers on the raw upgrade
// socket with the app's own JSON body. The headers of the bridge's internal fetch must not be
// copied onto it: "Transfer-Encoding: chunked" next to the bridge's own Content-Length, and a
// second Content-Type, make an answer a client's HTTP parser rejects, so the client sees a broken
// connection instead of the 401 or 403. The Responses proxy already drops them; checked too.
// In-process with a fake socket; no server, no network. Run from the repository root:
//   DATA_DIR=$(mktemp -d) npx tsx --tsconfig tsconfig.json tests/checks/check-g8-ws-handshake-framing.mts
import { EventEmitter } from "node:events";

const write = (line: string) => process.stdout.write(line + "\n");
let failed = 0;
const check = (name: string, ok: boolean, detail = "") => {
  if (!ok) failed++;
  write(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`);
};

const { createTrouteaiWsBridge } = await import("../../scripts/dev/v1-ws-bridge.mjs");
const { createResponsesWsProxy } = await import("../../scripts/dev/responses-ws-proxy.mjs");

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

// What the app's internal answer carries when Next streams it.
const refusal = (status: number) =>
  new Response(JSON.stringify({ error: { code: "ws_auth_invalid" } }), {
    status,
    headers: {
      "content-type": "application/json",
      "transfer-encoding": "chunked",
      "x-frame-options": "DENY",
    },
  });

function inspect(written: string) {
  const [head, body = ""] = written.split("\r\n\r\n");
  const lines = head.toLowerCase().split("\r\n");
  const count = (name: string) => lines.filter((l) => l.startsWith(`${name}:`)).length;
  return { status: lines[0], head: lines.join(" | "), body, count };
}

for (const status of [401, 403]) {
  const socket = fakeSocket();
  await createTrouteaiWsBridge({
    baseUrl: "http://127.0.0.1:20999",
    fetchImpl: async () => refusal(status),
  }).handleUpgrade(upgradeReq("/v1/ws") as never, socket as never, Buffer.alloc(0));
  const r = inspect(socket.written);
  check(
    `v1: a refused handshake answers ${status}`,
    r.status.startsWith(`http/1.1 ${status}`),
    r.status
  );
  check(
    `v1 ${status}: one framing (Content-Length, no Transfer-Encoding)`,
    r.count("content-length") === 1 && r.count("transfer-encoding") === 0,
    r.head
  );
  check(`v1 ${status}: one Content-Type`, r.count("content-type") === 1, r.head);
  check(`v1 ${status}: the app's own body`, r.body.includes("ws_auth_invalid"), r.body);
}

let calls = 0;
const socket = fakeSocket();
await createResponsesWsProxy({
  baseUrl: "http://127.0.0.1:20999",
  bridgeSecret: ["s", "e", "c"].join(""),
  fetchImpl: async () => (calls++, refusal(403)),
  wsFactory: async () => ({ send() {}, close() {} }),
}).handleUpgrade(upgradeReq("/v1/responses") as never, socket as never, Buffer.alloc(0));
const r = inspect(socket.written);
check(
  "responses: a refused handshake has one framing and one Content-Type",
  r.status.startsWith("http/1.1 403") &&
    r.count("content-length") === 1 &&
    r.count("transfer-encoding") === 0 &&
    r.count("content-type") === 1,
  r.head
);

process.exit(failed > 0 ? 1 : 0);
