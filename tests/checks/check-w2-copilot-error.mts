// Microsoft Copilot (web): an error the Copilot socket sends, or a socket that fails, stays an
// error for a request that is not streamed (an error status with the message), never a normal
// answer. A normal answer is unchanged, streamed and not. Fake socket and fake start request
// only; no network. Run from the repository root:
//   sh tests/checks/run.sh check-w2-copilot-error.mts
for (const level of ["log", "info", "debug", "warn", "error"] as const) console[level] = () => {};

type Json = any;
let scenario: "answer" | "error-event" | "socket-error" = "answer";

class FakeSocket {
  onopen: (() => void) | null = null;
  onmessage: ((ev: { data: string }) => void) | null = null;
  onerror: ((ev: { message?: string }) => void) | null = null;
  onclose: (() => void) | null = null;
  constructor(_url: string) {
    setTimeout(() => {
      if (scenario === "socket-error") {
        this.onerror?.({ message: "socket refused by the fake" });
        return;
      }
      this.onopen?.();
    }, 0);
  }
  send(raw: string) {
    const msg = JSON.parse(raw);
    if (msg.event !== "send") return;
    const say = (event: Json) => setTimeout(() => this.onmessage?.({ data: JSON.stringify(event) }), 0);
    if (scenario === "error-event") {
      say({ event: "error", error: "Copilot is busy right now" });
      return;
    }
    say({ event: "appendText", text: "Hello " });
    say({ event: "appendText", text: "shop" });
    say({ event: "done" });
  }
  close() {
    setTimeout(() => this.onclose?.(), 0);
  }
}
const fakeFetch = (async () =>
  new Response(JSON.stringify({ conversationId: "conv-example", remainingTurns: 50 }), {
    status: 200,
    headers: { "Content-Type": "application/json" },
  })) as typeof fetch;

// The import loads the proxy layer, which replaces globalThis.fetch with its own. The fakes are
// put in place after it, and nothing runs unless they are the ones in place.
const { CopilotWebExecutor } = await import("../../open-sse/executors/copilot-web.ts");
globalThis.fetch = fakeFetch;
(globalThis as Json).WebSocket = FakeSocket;
if (globalThis.fetch !== fakeFetch || (globalThis as Json).WebSocket !== FakeSocket) {
  process.stdout.write("FAIL  the fake fetch and socket are in place\n");
  process.exit(1);
}

let failed = 0;
const check = (name: string, ok: boolean, detail = "") => {
  if (!ok) failed++;
  process.stdout.write(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}\n`);
};

const executor = new CopilotWebExecutor();
const token = "ey" + "made-up-copilot-token";
const run = (stream: boolean) => {
  if (globalThis.fetch !== fakeFetch || (globalThis as Json).WebSocket !== FakeSocket) {
    process.stdout.write("FAIL  the fake fetch and socket are still in place\n");
    process.exit(1);
  }
  return executor.execute({
    model: "copilot",
    body: { messages: [{ role: "user", content: "hi" }] },
    stream,
    credentials: { apiKey: token },
  } as Json);
};

scenario = "answer";
{
  const { response } = await run(false);
  const text = await response.text();
  const json = JSON.parse(text);
  check(
    "a normal answer that is not streamed is 200 with the text",
    response.status === 200 && json.choices?.[0]?.message?.content === "Hello shop",
    `${response.status} ${text.slice(0, 120)}`
  );
}
{
  const { response } = await run(true);
  const text = await response.text();
  check(
    "a normal streamed answer carries the text, a stop and [DONE]",
    response.status === 200 &&
      text.includes('"content":"Hello "') &&
      text.includes('"finish_reason":"stop"') &&
      text.trimEnd().endsWith("data: [DONE]"),
    text.slice(0, 160)
  );
}

scenario = "error-event";
{
  const { response } = await run(false);
  const text = await response.text();
  check(
    "an error event of the socket is an error status, not a 200 answer",
    response.status >= 400,
    `${response.status} ${text.slice(0, 160)}`
  );
  check(
    "the error answer carries the message Copilot sent",
    text.includes("Copilot is busy right now") && !text.includes("(empty response)"),
    text.slice(0, 160)
  );
}

scenario = "socket-error";
{
  const { response } = await run(false);
  const text = await response.text();
  check(
    "a socket that fails is an error status, not a 200 answer",
    response.status >= 400 && !text.includes("(empty response)"),
    `${response.status} ${text.slice(0, 160)}`
  );
}

if (failed) process.exitCode = 1;
