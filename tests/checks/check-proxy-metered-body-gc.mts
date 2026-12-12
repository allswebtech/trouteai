// Every upstream call goes through the payload meter (open-sse/utils/proxyPayloadMetering.ts). It
// hands back its own Response, whose body reads the fetch Response's body on the first read.
// undici cancels the body of a fetch Response that is garbage collected before anything locked or
// read that body ("Response object has been garbage collected"). When the meter kept only the body
// and let the fetch Response go, a collection between the answer's headers and the first read
// emptied the answer: a 200 that read as 0 bytes. On a busy computer a non-streamed combo request
// then answered 502 "Invalid SSE response for non-streaming request" and paused the account.
// Here a local server answers, the collector runs before the first read, and the body must still be
// whole, streamed and not, through undici's fetch and Node's own. A metered answer nobody reads
// must still let the upstream go once it is collected, and a cancel must still reach it.
// Run from the repository root:
//   sh tests/checks/run.sh check-proxy-metered-body-gc.mts
import http from "node:http";
import type { AddressInfo } from "node:net";
import v8 from "node:v8";
import vm from "node:vm";
import { fetch as undiciFetch } from "undici";

const { meterPayloadAttempt } = await import("../../open-sse/utils/proxyPayloadMetering.ts");

let failed = 0;
function check(name: string, ok: boolean, detail = "") {
  if (!ok) failed++;
  process.stdout.write(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}\n`);
}

v8.setFlagsFromString("--expose-gc");
const gc = vm.runInNewContext("gc") as () => void;
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
// Finalizers run in a task after the collection that found their object.
async function collect(rounds = 3) {
  for (let i = 0; i < rounds; i++) {
    gc();
    await sleep(20);
  }
}

const ev = (type: string, data: Record<string, unknown>) =>
  `event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`;
const SSE =
  ev("message_start", { message: { id: "msg_gc", role: "assistant", content: [] } }) +
  ev("content_block_delta", { index: 0, delta: { type: "text_delta", text: "whole answer" } }) +
  ev("message_stop", {});
const JSON_BODY = JSON.stringify({ id: "msg_gc", content: [{ type: "text", text: "whole" }] });

const endless = { opened: 0, closed: 0 };
const server = http.createServer((req, res) => {
  if (req.url === "/sse") {
    res.writeHead(200, { "content-type": "text/event-stream" });
    for (const part of SSE.split("\n\n").filter(Boolean)) res.write(part + "\n\n");
    res.end();
    return;
  }
  if (req.url === "/json") {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON_BODY);
    return;
  }
  // An answer that never ends: only a cancel (or the client going away) closes it.
  endless.opened++;
  res.writeHead(200, { "content-type": "text/event-stream" });
  const tick = setInterval(() => res.write(ev("ping", {})), 20);
  res.on("close", () => {
    clearInterval(tick);
    endless.closed++;
  });
});
await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

type Send = (url: string) => Promise<Response>;
const transports: [string, Send][] = [
  ["undici", (url) => undiciFetch(url) as unknown as Promise<Response>],
  ["node", (url) => globalThis.fetch(url)],
];
// As in the gateway, the request carries a live signal.
const meter = (send: Send, url: string) =>
  meterPayloadAttempt(() => send(url), url, { signal: new AbortController().signal }, () => {});

async function waitFor(ok: () => boolean, ms: number) {
  const end = Date.now() + ms;
  while (!ok() && Date.now() < end) {
    gc();
    await sleep(20);
  }
  return ok();
}

try {
  for (const [name, send] of transports) {
    for (const [path, expected] of [
      ["/sse", SSE],
      ["/json", JSON_BODY],
    ] as const) {
      const sizes: number[] = [];
      for (let i = 0; i < 10; i++) {
        const res = await meter(send, base + path);
        await collect();
        sizes.push((await res.text()).length);
      }
      check(
        `${name} fetch, ${path}: a metered answer read after a collection is whole, every time`,
        sizes.every((n) => n === expected.length),
        `${sizes.join(",")} of ${expected.length}`
      );
    }

    // Read one event, then cancel: the upstream answer must end.
    const closedBefore = endless.closed;
    const res = await meter(send, base + "/endless");
    const reader = res.body!.getReader();
    const first = await reader.read();
    await reader.cancel("client left");
    check(
      `${name} fetch: a cancel of a metered answer reaches the upstream`,
      !first.done && (await waitFor(() => endless.closed > closedBefore, 3000)),
      `closed ${endless.closed - closedBefore}`
    );

    // Never read, dropped: once collected, the upstream answer must end as with a bare fetch,
    // also while the request's signal (kept here, never aborted) is still alive.
    const closedBeforeDrop = endless.closed;
    const requestSignal = new AbortController().signal;
    await (async () => {
      const dropped = await meterPayloadAttempt(
        () => send(base + "/endless"),
        base + "/endless",
        { signal: requestSignal },
        () => {}
      );
      check(`${name} fetch: the endless answer started`, dropped.status === 200);
    })();
    check(
      `${name} fetch: a metered answer nobody reads lets the upstream go once collected`,
      (await waitFor(() => endless.closed > closedBeforeDrop, 5000)) && !requestSignal.aborted,
      `closed ${endless.closed - closedBeforeDrop}`
    );
  }
} finally {
  server.closeAllConnections();
  server.close();
}

process.exit(failed ? 1 : 0);
