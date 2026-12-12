// Microsoft 365 Copilot (web): a failed handshake, a socket that fails, or a turn that ends with
// no content stays an error for a request that is not streamed (an error status with the
// message), never a normal answer. A normal answer is unchanged, streamed and not. Fake socket
// only (set through the module's own test hook); no network. Run from the repository root:
//   sh tests/checks/run.sh check-w2-m365-error.mts
for (const level of ["log", "info", "debug", "warn", "error"] as const) console[level] = () => {};

type Json = any;
const RS = String.fromCharCode(0x1e);
let scenario: "answer" | "handshake-error" | "empty" | "socket-error" = "answer";
let socketsMade = 0;

class FakeSocket {
  private handlers = new Map<string, Array<(...args: unknown[]) => void>>();
  constructor(_url: string, _opts?: unknown) {
    socketsMade++;
    setTimeout(() => {
      if (scenario === "socket-error") this.emit("error", new Error("socket refused by the fake"));
      else this.emit("open");
    }, 0);
  }
  on(event: string, fn: (...args: unknown[]) => void) {
    const list = this.handlers.get(event) ?? [];
    list.push(fn);
    this.handlers.set(event, list);
    return this;
  }
  // The turn transport (m365Turn.ts) also takes its handlers off again and may end the socket.
  readyState = 1;
  off(event: string, fn: (...args: unknown[]) => void) {
    this.handlers.set(
      event,
      (this.handlers.get(event) ?? []).filter((h) => h !== fn)
    );
    return this;
  }
  terminate() {
    this.readyState = 3;
  }
  private emit(event: string, ...args: unknown[]) {
    for (const fn of this.handlers.get(event) ?? []) fn(...args);
  }
  private reply(frames: Json[]) {
    setTimeout(() => {
      this.emit("message", Buffer.from(frames.map((f) => JSON.stringify(f) + RS).join("")));
    }, 0);
  }
  send(raw: string) {
    for (const part of raw.split(RS).filter(Boolean)) {
      const frame = JSON.parse(part);
      if (frame.protocol === "json") {
        this.reply([scenario === "handshake-error" ? { error: "handshake refused" } : {}]);
      } else if (frame.type === 4) {
        if (scenario === "empty") this.reply([{ type: 3, invocationId: "0" }]);
        else
          this.reply([
            {
              type: 1,
              target: "update",
              arguments: [{ messages: [{ author: "bot", text: "Hello shop" }] }],
            },
            { type: 3, invocationId: "0" },
          ]);
      }
    }
  }
  close() {
    this.readyState = 3;
    setTimeout(() => this.emit("close"), 0);
  }
}

const mod = await import("../../open-sse/executors/copilot-m365-web.ts");
mod.__setCopilotM365WebSocketForTesting(FakeSocket as Json);
// The executor talks only over the socket; any fetch would be a real request.
const realFetch = globalThis.fetch;
globalThis.fetch = (async () => {
  throw new Error("no network in this check");
}) as typeof fetch;

let failed = 0;
const check = (name: string, ok: boolean, detail = "") => {
  if (!ok) failed++;
  process.stdout.write(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}\n`);
};

const executor = new mod.CopilotM365WebExecutor();
const credential = "access_token=" + "made-up-m365-value" + ";chathubPath=alpha@example-tenant";
const run = (stream: boolean) =>
  executor.execute({
    model: "copilot-m365",
    body: { messages: [{ role: "user", content: "hi" }] },
    stream,
    credentials: { apiKey: credential },
  } as Json);

scenario = "answer";
{
  const { response } = await run(false);
  const text = await response.text();
  let content = "";
  try {
    content = JSON.parse(text).choices?.[0]?.message?.content;
  } catch {}
  check(
    "a normal answer that is not streamed is 200 with the text",
    response.status === 200 && content === "Hello shop",
    `${response.status} ${text.slice(0, 120)}`
  );
}
{
  const { response } = await run(true);
  const text = await response.text();
  check(
    "a normal streamed answer carries the text, a stop and [DONE]",
    response.status === 200 &&
      text.includes('"content":"Hello shop"') &&
      text.includes('"finish_reason":"stop"') &&
      text.trimEnd().endsWith("data: [DONE]"),
    text.slice(0, 160)
  );
}

// The answer names the kind of failure; the upstream's own text stays out of it.
for (const [name, expected] of [
  ["handshake-error", "m365_handshake_error"],
  ["empty", "no content"],
  ["socket-error", "m365_socket_error"],
] as const) {
  scenario = name;
  const { response } = await run(false);
  const text = await response.text();
  check(
    `${name}: an answer that is not streamed is an error status, not a 200 answer`,
    response.status >= 400 && !text.includes("(empty response)"),
    `${response.status} ${text.slice(0, 160)}`
  );
  check(`${name}: the error answer names the failure`, text.includes(expected), text.slice(0, 160));
  check(
    `${name}: the upstream's own text is not passed on`,
    !text.includes("handshake refused") && !text.includes("socket refused by the fake")
  );
}

check("every request used the fake socket", socketsMade === 5, `${socketsMade} sockets`);
globalThis.fetch = realFetch;
if (failed) process.exitCode = 1;
