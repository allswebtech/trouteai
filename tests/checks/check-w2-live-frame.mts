// A frame on the live dashboard socket that is JSON but not a message object (null, a subscribe
// whose channels is not a list) must not throw: the throw came out of the socket's message
// listener as an uncaught exception, and the connection then read no further frames (no pong).
// A valid subscribe and ping answer as before. The socket server runs in-process behind an own
// HTTP server on a port the system picks; fetch is replaced after the imports. Run from the
// repository root:
//   sh tests/checks/run.sh check-w2-live-frame.mts
process.env.TROUTEAI_ENABLE_LIVE_WS = "0";
process.env.API_KEY_SECRET ||= "fake-check-secret-" + "0000000000000000";
const write = (line: string) => process.stdout.write(line + "\n");
for (const k of ["log", "info", "warn", "debug", "error"] as const) console[k] = () => {};

let failed = 0;
const check = (name: string, ok: boolean, detail = "") => {
  if (!ok) failed++;
  write(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`);
};

const uncaught: string[] = [];
process.on("uncaughtException", (err) => uncaught.push(String((err as Error)?.message || err)));
process.on("unhandledRejection", (err) => uncaught.push(String((err as Error)?.message || err)));

const http = await import("node:http");
const { WebSocket } = await import("ws");
const { createApiKey } = await import("../../src/lib/db/apiKeys.ts");
const { emit } = await import("../../src/lib/events/eventBus.ts");
const { startLiveDashboardServer } = await import("../../src/server/ws/liveServer.ts");
await startLiveDashboardServer(0, "127.0.0.1", { standalone: false });

const seen: string[] = [];
globalThis.fetch = (async (input: unknown) => {
  seen.push(String(input instanceof Request ? input.url : input));
  throw new Error("no network in this check");
}) as typeof fetch;

const key = (await createApiKey("live-frame-check", "fake-machine-0001")) as { key: string };
const server = http.createServer((_req, res) => res.writeHead(404).end());
server.on("upgrade", (req, socket, head) =>
  globalThis.__trouteaiLiveWsUpgrade?.(req, socket, head)
);
await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
const port = (server.address() as { port: number }).port;

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
async function waitFor(got: any[], pred: (m: any) => boolean, ms = 3000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    const hit = got.find(pred);
    if (hit) return hit;
    await sleep(25);
  }
  return null;
}

async function connect() {
  const ws = new WebSocket(`ws://127.0.0.1:${port}/live-ws`, {
    headers: { authorization: `Bearer ${key.key}` },
  });
  const got: any[] = [];
  ws.on("message", (data) => {
    try {
      got.push(JSON.parse(String(data)));
    } catch {}
  });
  await new Promise((resolve, reject) => {
    ws.once("open", resolve);
    ws.once("error", reject);
  });
  ws.send(JSON.stringify({ type: "subscribe", channels: ["requests"] }));
  const welcome = await waitFor(got, (m) => m?.type === "welcome");
  return { ws, got, welcome };
}

const cases: Array<[string, string]> = [
  ["a null frame", "null"],
  ["a subscribe whose channels is a number", JSON.stringify({ type: "subscribe", channels: 5 })],
  ["a subscribe without channels while events are buffered", JSON.stringify({ type: "subscribe" })],
];

for (const [label, frame] of cases) {
  if (label.includes("buffered")) {
    emit("request.started", { id: "req-" + "alpha", model: "m", provider: "p" } as never);
  }
  const { ws, got, welcome } = await connect();
  check(`${label}: a valid subscribe first gets its welcome`, Boolean(welcome));
  const before = uncaught.length;
  got.length = 0;
  ws.send(frame);
  ws.send(JSON.stringify({ type: "ping" }));
  const pong = await waitFor(got, (m) => m?.type === "pong", 2000);
  check(
    `${label}: no uncaught exception`,
    uncaught.length === before,
    uncaught.slice(before).join(" | ")
  );
  check(`${label}: the connection still answers a ping`, Boolean(pong));
  ws.terminate();
}

check("no request left the process", seen.length === 0, seen.join(" "));
server.close();
process.exit(failed ? 1 : 0);
