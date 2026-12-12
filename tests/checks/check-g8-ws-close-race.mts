// The close code a WebSocket client sees when a bridge closes the session (here: a fragmented
// message past the cap). The bridge writes the close frame and ends its side; if it then destroys
// the socket while the client is still writing, the client's next bytes are answered with a TCP
// reset, and the reset throws away the close frame the client has not read yet: the client sees
// 1006 (connection lost) instead of 1009. A client that is slow to read (a loaded machine) hits
// it. Here the client stops reading for 400 ms after the cap, keeps writing, then reads.
// Loopback socket, no gateway. From the repository root:
//   DATA_DIR=$(mktemp -d) WS_CLOSE_PORT=21192 npx tsx --tsconfig tsconfig.json tests/checks/check-g8-ws-close-race.mts
import http from "node:http";
import net from "node:net";

const write = (line: string) => process.stdout.write(line + "\n");
let failed = 0;
const check = (name: string, ok: boolean, detail = "") => {
  if (!ok) failed++;
  write(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`);
};

const { createTrouteaiWsBridge } = await import("../../scripts/dev/v1-ws-bridge.mjs");
const { createResponsesWsProxy } = await import("../../scripts/dev/responses-ws-proxy.mjs");
const PORT = Number(process.env.WS_CLOSE_PORT || 21192);
const MB = 1024 * 1024;

const v1 = createTrouteaiWsBridge({
  baseUrl: `http://127.0.0.1:${PORT}`,
  fetchImpl: async () => Response.json({ ok: true, originChecked: true, path: "/v1/ws" }),
});
const responses = createResponsesWsProxy({
  baseUrl: `http://127.0.0.1:${PORT}`,
  bridgeSecret: ["s", "e", "c"].join(""),
  fetchImpl: async () => Response.json({ ok: true }),
  wsFactory: async () => ({ send() {}, close() {} }),
});
const server = http.createServer((_req, res) => res.end());
server.on("upgrade", (req, socket, head) => {
  const bridge = String(req.url).startsWith("/v1/ws") ? v1 : responses;
  void bridge.handleUpgrade(req, socket, head);
});
await new Promise<void>((r) => server.listen(PORT, "127.0.0.1", () => r()));

/** A masked client frame (zero mask), opcode and fin as given. */
function frame(opcode: number, payload: Buffer, fin: boolean) {
  let header: Buffer;
  if (payload.length < 126) {
    header = Buffer.from([0, 0x80 | payload.length]);
  } else if (payload.length <= 0xffff) {
    header = Buffer.alloc(4);
    header[1] = 0x80 | 126;
    header.writeUInt16BE(payload.length, 2);
  } else {
    header = Buffer.alloc(10);
    header[1] = 0x80 | 127;
    header.writeBigUInt64BE(BigInt(payload.length), 2);
  }
  header[0] = (fin ? 0x80 : 0) | opcode;
  return Buffer.concat([header, Buffer.alloc(4), payload]);
}

/** The close code in the server's frames after the 101 answer, or what ended the read. */
function closeCodeIn(bytes: Buffer): number | null {
  let offset = bytes.indexOf("\r\n\r\n") + 4;
  while (offset > 3 && offset + 2 <= bytes.length) {
    const opcode = bytes[offset] & 0x0f;
    let len = bytes[offset + 1] & 0x7f;
    let head = 2;
    if (len === 126) {
      len = bytes.readUInt16BE(offset + 2);
      head = 4;
    } else if (len === 127) {
      len = Number(bytes.readBigUInt64BE(offset + 2));
      head = 10;
    }
    if (opcode === 0x8) return len >= 2 ? bytes.readUInt16BE(offset + head) : 1005;
    offset += head + len;
  }
  return null;
}

async function slowReader(path: string, capMb: number): Promise<string> {
  const socket = net.connect(PORT, "127.0.0.1");
  socket.on("error", () => {});
  await new Promise((r) => socket.once("connect", r));
  const chunks: Buffer[] = [];
  let ended = "";
  socket.on("data", (d) => chunks.push(d));
  socket.on("error", (e: NodeJS.ErrnoException) => (ended ||= e.code || "error"));
  socket.on("close", () => (ended ||= "close"));
  socket.write(
    [
      `GET ${path} HTTP/1.1`,
      `Host: 127.0.0.1:${PORT}`,
      "Upgrade: websocket",
      "Connection: Upgrade",
      "Sec-WebSocket-Version: 13",
      "Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==",
      "",
      "",
    ].join("\r\n")
  );
  for (let i = 0; i < 100 && !Buffer.concat(chunks).includes("\r\n\r\n"); i++) {
    await new Promise((r) => setTimeout(r, 20));
  }
  // From here on the client does not read, as a busy client would not.
  socket.pause();
  const piece = Buffer.alloc(MB, 0x20);
  const send = (b: Buffer) =>
    new Promise<void>((r) => (socket.destroyed ? r() : socket.write(b, () => r())));
  await send(frame(0x1, piece, false));
  for (let i = 1; i <= capMb + 2; i++) await send(frame(0x0, piece, false));
  // The cap is passed; the client keeps writing small pieces for 400 ms before it reads again.
  const until = Date.now() + 400;
  while (Date.now() < until && !socket.destroyed) {
    socket.write(frame(0x0, Buffer.alloc(1024, 0x20), false));
    await new Promise((r) => setTimeout(r, 10));
  }
  socket.resume();
  for (let i = 0; i < 100 && !ended; i++) await new Promise((r) => setTimeout(r, 50));
  socket.destroy();
  const code = closeCodeIn(Buffer.concat(chunks));
  return code === null ? `no close frame (${ended || "open"})` : String(code);
}

for (const [path, cap] of [
  ["/v1/ws", 64],
  ["/v1/responses", 16],
] as const) {
  const got = await slowReader(path, cap);
  check(`${path}: a client slow to read still gets the close frame 1009`, got === "1009", got);
}
server.close();
process.exit(failed > 0 ? 1 : 0);
