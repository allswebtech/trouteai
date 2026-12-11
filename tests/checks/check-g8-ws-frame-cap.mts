// Size caps on the /v1/ws bridge (scripts/dev/v1-ws-bridge.mjs): one frame and one reassembled
// (fragmented) message are capped at 64 MB, the HTTP body limit of the same /v1 endpoints
// (MAX_BODY_BYTES_LLM_API). Past it the bridge closes with 1009 (message too big) instead of
// buffering what a frame header claims (up to 2^53 bytes). Also: a close frame really carries its
// code, an unmasked client frame closes with 1002, and a message under the cap still goes through.
// The Responses WebSocket proxy already had caps (16 MB, 1009); it is checked here too.
// In-process with a fake socket; no server, no network. Run from the repository root:
//   DATA_DIR=$(mktemp -d) npx tsx --tsconfig tsconfig.json tests/checks/check-g8-ws-frame-cap.mts
import { EventEmitter } from "node:events";

const write = (line: string) => process.stdout.write(line + "\n");
let failed = 0;
const check = (name: string, ok: boolean, detail = "") => {
  if (!ok) failed++;
  write(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`);
};

const { createTrouteaiWsBridge } = await import("../../scripts/dev/v1-ws-bridge.mjs");
const { createResponsesWsProxy } = await import("../../scripts/dev/responses-ws-proxy.mjs");

const MB = 1024 * 1024;
let posts: number[] = [];

async function fakeFetch(input: unknown, init: { method?: string; body?: string } = {}) {
  const url = new URL(String(input));
  if (init.method === "POST" && url.pathname !== "/api/internal/codex-responses-ws") {
    posts.push(String(init.body || "").length);
    return Response.json({ ok: true });
  }
  return Response.json({
    ok: true,
    originChecked: true,
    path: "/v1/ws",
    authenticated: true,
    authType: "api_key",
  });
}

function fakeSocket() {
  const s = new EventEmitter() as EventEmitter & Record<string, any>;
  s.chunks = [] as Buffer[];
  s.writable = true;
  s.destroyed = false;
  s.ended = false;
  s.write = (d: unknown) => {
    s.chunks.push(Buffer.isBuffer(d) ? d : Buffer.from(String(d), "latin1"));
    return true;
  };
  s.end = (d?: unknown) => {
    if (d) s.write(d);
    s.writable = false;
    s.ended = true;
  };
  s.destroy = () => {
    s.destroyed = true;
  };
  s.setNoDelay = () => {};
  s.unshift = () => {};
  return s;
}

/** The close code of the first close frame the server wrote, or null. */
function closeCode(socket: Record<string, any>): number | null {
  const all: Buffer = Buffer.concat(socket.chunks);
  const start = all.indexOf("\r\n\r\n");
  let offset = start >= 0 ? start + 4 : 0;
  while (offset + 2 <= all.length) {
    const opcode = all[offset] & 0x0f;
    let len = all[offset + 1] & 0x7f;
    let head = 2;
    if (len === 126) {
      len = all.readUInt16BE(offset + 2);
      head = 4;
    } else if (len === 127) {
      len = Number(all.readBigUInt64BE(offset + 2));
      head = 10;
    }
    if (opcode === 0x8) return len >= 2 ? all.readUInt16BE(offset + head) : 1005;
    offset += head + len;
  }
  return null;
}

/** A client frame: masked unless told otherwise; `claim` overrides the length in the header. */
function frame(
  opcode: number,
  payload: Buffer,
  { fin = true, claim, masked = true } = {} as {
    fin?: boolean;
    claim?: bigint;
    masked?: boolean;
  }
) {
  const length = claim ?? BigInt(payload.length);
  let header: Buffer;
  if (length < 126n) {
    header = Buffer.from([0, Number(length)]);
  } else if (length <= 0xffffn) {
    header = Buffer.alloc(4);
    header[1] = 126;
    header.writeUInt16BE(Number(length), 2);
  } else {
    header = Buffer.alloc(10);
    header[1] = 127;
    header.writeBigUInt64BE(length, 2);
  }
  header[0] = (fin ? 0x80 : 0) | opcode;
  if (!masked) return Buffer.concat([header, payload]);
  header[1] |= 0x80;
  // A zero mask keeps the payload as it is.
  return Buffer.concat([header, Buffer.alloc(4), payload]);
}

const tick = () => new Promise((r) => setTimeout(r, 20));

async function openV1() {
  const bridge = createTrouteaiWsBridge({
    baseUrl: "http://127.0.0.1:20999",
    fetchImpl: fakeFetch,
  });
  const socket = fakeSocket();
  const req = {
    url: "/v1/ws",
    headers: {
      host: "127.0.0.1",
      upgrade: "websocket",
      "sec-websocket-key": "dGhlIHNhbXBsZSBub25jZQ==",
    },
    socket: { remoteAddress: "127.0.0.1" },
  };
  await bridge.handleUpgrade(req as never, socket as never, Buffer.alloc(0));
  return socket;
}

const request = (size: number) =>
  Buffer.from(
    JSON.stringify({
      type: "request",
      id: "r1",
      endpoint: "/v1/messages",
      payload: {
        model: "m",
        stream: false,
        messages: [{ role: "user", content: "x".repeat(size) }],
      },
    })
  );

// One frame whose header claims 1 TB: closed at once, nothing buffered.
let socket = await openV1();
socket.emit("data", frame(0x1, Buffer.alloc(0), { claim: 2n ** 40n }));
await tick();
let code = closeCode(socket);
check("v1: a frame header claiming 1 TB closes with 1009", code === 1009, `close code ${code}`);
check("v1: and the socket is ended", socket.ended === true, `ended ${socket.ended}`);
socket.emit("close");

// A frame just over the cap (64 MB + 1), header only.
socket = await openV1();
socket.emit("data", frame(0x1, Buffer.alloc(0), { claim: BigInt(64 * MB + 1) }));
await tick();
code = closeCode(socket);
check("v1: a frame of 64 MB + 1 byte closes with 1009", code === 1009, `close code ${code}`);
socket.emit("close");

// A fragmented message growing past the cap: 1 MB pieces, 70 of them.
socket = await openV1();
const piece = Buffer.alloc(MB, 0x20);
socket.emit("data", frame(0x1, piece, { fin: false }));
let sentPieces = 1;
for (; sentPieces < 70 && closeCode(socket) === null; sentPieces++) {
  socket.emit("data", frame(0x0, piece, { fin: false }));
  await new Promise((r) => setImmediate(r));
}
await tick();
code = closeCode(socket);
check("v1: a fragmented message past 64 MB closes with 1009", code === 1009, `close code ${code}`);
check("v1: it closes at the cap, not later", sentPieces <= 66, `${sentPieces} pieces of 1 MB sent`);
socket.emit("close");

// Under the cap: a 2 MB request in one frame and a request in three fragments still go through.
posts = [];
socket = await openV1();
socket.emit("data", frame(0x1, request(2 * MB)));
await tick();
check(
  "v1: a 2 MB request in one frame reaches the endpoint",
  posts.length === 1 && posts[0] > 2 * MB,
  `posts ${posts.length}`
);
const whole = request(300 * 1024);
const third = Math.floor(whole.length / 3);
socket.emit("data", frame(0x1, whole.subarray(0, third), { fin: false }));
socket.emit("data", frame(0x0, whole.subarray(third, 2 * third), { fin: false }));
socket.emit("data", frame(0x0, whole.subarray(2 * third)));
await tick();
check(
  "v1: a request in three fragments reaches the endpoint",
  posts.length === 2,
  `posts ${posts.length}`
);
check(
  "v1: and the session stays open",
  closeCode(socket) === null,
  `close code ${closeCode(socket)}`
);
socket.emit("close");

// A client close frame is answered with a close frame that carries a code.
socket = await openV1();
const goodbye = Buffer.alloc(2);
goodbye.writeUInt16BE(1000, 0);
socket.emit("data", frame(0x8, goodbye));
await tick();
code = closeCode(socket);
check(
  "v1: a client close is answered with a close frame (1000)",
  code === 1000,
  `close code ${code}`
);
socket.emit("close");

// An unmasked client frame is a protocol error (RFC 6455 5.1): closed with 1002.
socket = await openV1();
socket.emit("data", frame(0x1, Buffer.from("{}"), { masked: false }));
await tick();
code = closeCode(socket);
check("v1: an unmasked frame closes with 1002", code === 1002, `close code ${code}`);
socket.emit("close");

// The Responses WebSocket proxy: its own caps (16 MB) close with 1009 too.
async function openResponses() {
  const proxy = createResponsesWsProxy({
    baseUrl: "http://127.0.0.1:20999",
    bridgeSecret: ["s", "e", "c"].join(""),
    fetchImpl: fakeFetch,
    wsFactory: async () => ({ send() {}, close() {} }),
  });
  const s = fakeSocket();
  const req = {
    url: "/v1/responses",
    headers: {
      host: "127.0.0.1",
      upgrade: "websocket",
      "sec-websocket-key": "dGhlIHNhbXBsZSBub25jZQ==",
    },
    socket: { remoteAddress: "127.0.0.1" },
  };
  await proxy.handleUpgrade(req as never, s as never, Buffer.alloc(0));
  return s;
}
socket = await openResponses();
socket.emit("data", frame(0x1, Buffer.alloc(0), { claim: 2n ** 40n }));
await tick();
code = closeCode(socket);
check(
  "responses: a frame header claiming 1 TB closes with 1009",
  code === 1009,
  `close code ${code}`
);
socket.emit("close");
socket = await openResponses();
socket.emit("data", frame(0x1, piece, { fin: false }));
for (let i = 0; i < 20 && closeCode(socket) === null; i++) {
  socket.emit("data", frame(0x0, piece, { fin: false }));
  await new Promise((r) => setImmediate(r));
}
await tick();
code = closeCode(socket);
check(
  "responses: a fragmented message past 16 MB closes with 1009",
  code === 1009,
  `close code ${code}`
);
socket.emit("close");

process.exit(failed > 0 ? 1 : 0);
