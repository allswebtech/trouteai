// The Devin CLI executor (open-sse/executors/devin-cli.ts) when its program cannot be started.
// The "error" handler sent the error to the client and closed the stream; the "close" event that
// follows called finish() again, which wrote to the closed stream and threw "Invalid state:
// Controller is already closed" as an uncaught exception (the server logs it). CLI_DEVIN_BIN
// names a program that does not exist in the check's throwaway DATA_DIR.
// Run from the repository root:
//   sh tests/checks/run.sh check-w2-devin-spawn-error.mts
import path from "node:path";

for (const level of ["log", "info", "debug", "warn"] as const) console[level] = () => {};
const { DevinCliExecutor } = await import("../../open-sse/executors/devin-cli.ts");

let failed = 0;
function check(name: string, ok: boolean, detail = "") {
  if (!ok) failed++;
  process.stdout.write(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}\n`);
}

const uncaught: string[] = [];
process.on("uncaughtException", (err) => uncaught.push(String(err?.message || err)));

process.env.CLI_DEVIN_BIN = path.join(process.env.DATA_DIR || process.cwd(), "missing-devin");
const result = await new DevinCliExecutor().execute({
  model: "swe-shop",
  body: { messages: [{ role: "user", content: "Hi" }] },
  stream: true,
  credentials: {},
  signal: null,
  log: null,
} as never);
const reader = result.response.body!.getReader();
const dec = new TextDecoder();
let text = "";
let error: unknown = null;
try {
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    text += dec.decode(value, { stream: true });
  }
} catch (err) {
  error = err;
}
await new Promise((resolve) => setTimeout(resolve, 300));

check(
  "a program that cannot start gives the client the error",
  !error && text.includes("Devin CLI not found") && text.includes('"code":"spawn_failed"'),
  String(error ?? text.slice(0, 120))
);
check(
  "the stream ends with one [DONE]",
  text.endsWith("data: [DONE]\n\n") && text.split("data: [DONE]").length === 2
);
check(
  "a program that cannot start causes no uncaught exception",
  uncaught.length === 0,
  uncaught.join(" | ")
);

process.exit(failed > 0 ? 1 : 0);
