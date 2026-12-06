// Auggie streaming: output the CLI still writes after the client went away (an abort, or a
// cancelled stream) is dropped. Before, it was written into the closed stream, and the throw
// inside the child's output handler was an uncaught exception that could end the server.
// A normal answer still streams, ends with finish_reason "stop" and [DONE].
// Run from the repository root:
//   DATA_DIR=$(mktemp -d) npx tsx --tsconfig tsconfig.json tests/checks/check-w2-auggie-late-output.mts
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

let failed = 0;
const check = (name: string, ok: boolean, detail = "") => {
  if (!ok) failed++;
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`);
};

const uncaught: string[] = [];
process.on("uncaughtException", (err) => {
  uncaught.push(err instanceof Error ? err.message : String(err));
});

const binDir = fs.mkdtempSync(path.join(process.env.TMPDIR || os.tmpdir(), "w2-auggie-"));
const lateBin = path.join(binDir, "made-up-auggie-late");
const plainBin = path.join(binDir, "made-up-auggie-plain");
// A made-up CLI: answers "model list" with nothing; otherwise prints one line, ignores the
// stop signal, and prints another line a moment later.
fs.writeFileSync(
  lateBin,
  [
    "#!/bin/sh",
    'if [ "$1" = "model" ]; then exit 0; fi',
    "trap '' TERM",
    "cat >/dev/null",
    "echo first",
    "sleep 1",
    "echo late",
    "exit 0",
    "",
  ].join("\n"),
  { mode: 0o755 }
);
fs.writeFileSync(
  plainBin,
  [
    "#!/bin/sh",
    'if [ "$1" = "model" ]; then exit 0; fi',
    "cat >/dev/null",
    "echo hello from the made-up cli",
    "exit 0",
    "",
  ].join("\n"),
  { mode: 0o755 }
);

const { AuggieExecutor, __resetAuggieModels } = await import("../../open-sse/executors/auggie.ts");

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function lateOutputCase(label: string, stop: "abort" | "cancel") {
  process.env.AUGGIE_BIN = lateBin;
  __resetAuggieModels();
  uncaught.length = 0;
  const controller = new AbortController();
  const executor = new AuggieExecutor();
  const { response } = await executor.execute({
    model: "",
    body: { messages: [{ role: "user", content: "hi" }] },
    stream: true,
    credentials: {},
    signal: controller.signal,
    log: null,
  } as never);
  const reader = response.body!.getReader();
  const first = await reader.read();
  const firstText = first.value ? new TextDecoder().decode(first.value) : "";
  if (stop === "abort") controller.abort();
  else await reader.cancel();
  // The made-up CLI prints its late line about one second after the first one.
  await sleep(1800);
  check(`${label}: the first line streamed`, firstText.includes("chat.completion.chunk"));
  check(
    `${label}: late output after the client left raises no uncaught exception`,
    uncaught.length === 0,
    uncaught.join(" | ")
  );
  if (stop === "abort") controller.abort();
}

await lateOutputCase("abort", "abort");
await lateOutputCase("cancelled stream", "cancel");

{
  process.env.AUGGIE_BIN = plainBin;
  __resetAuggieModels();
  uncaught.length = 0;
  const executor = new AuggieExecutor();
  const { response } = await executor.execute({
    model: "",
    body: { messages: [{ role: "user", content: "hi" }] },
    stream: true,
    credentials: {},
    signal: new AbortController().signal,
    log: null,
  } as never);
  const text = await response.text();
  check("normal answer: content streamed", text.includes("hello from the made-up cli"));
  check("normal answer: ends with finish_reason stop", text.includes('"finish_reason":"stop"'));
  check("normal answer: ends with [DONE]", text.trimEnd().endsWith("data: [DONE]"));
  check("normal answer: no uncaught exception", uncaught.length === 0, uncaught.join(" | "));
}

fs.rmSync(binDir, { recursive: true, force: true });
console.log(
  failed === 0 ? "auggie late output: all passed" : `auggie late output: ${failed} failed`
);
process.exit(failed === 0 ? 0 : 1);
