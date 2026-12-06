// Auggie: a character whose UTF-8 bytes reach the gateway in two pieces of the CLI's output
// stays whole. Each piece was decoded on its own, so "café" came out with replacement
// characters, in the stream and in the buffered answer. Plain ASCII output is unchanged.
// Run from the repository root:
//   DATA_DIR=$(mktemp -d) npx tsx --tsconfig tsconfig.json tests/checks/check-w2-auggie-utf8.mts
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

let failed = 0;
const check = (name: string, ok: boolean, detail = "") => {
  if (!ok) failed++;
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`);
};

const binDir = fs.mkdtempSync(path.join(process.env.TMPDIR || os.tmpdir(), "w2-auggie-utf8-"));
const splitBin = path.join(binDir, "made-up-auggie-split");
// A made-up CLI: answers "model list" with nothing; otherwise prints "café ok" with the two
// bytes of "é" written a moment apart.
fs.writeFileSync(
  splitBin,
  [
    "#!/bin/sh",
    'if [ "$1" = "model" ]; then exit 0; fi',
    "cat >/dev/null",
    "printf 'caf\\303'",
    "sleep 0.3",
    "printf '\\251 ok\\n'",
    "exit 0",
    "",
  ].join("\n"),
  { mode: 0o755 }
);
process.env.AUGGIE_BIN = splitBin;

const { AuggieExecutor, __resetAuggieModels } = await import("../../open-sse/executors/auggie.ts");

async function run(stream: boolean) {
  __resetAuggieModels();
  const executor = new AuggieExecutor();
  const { response } = await executor.execute({
    model: "",
    body: { messages: [{ role: "user", content: "hi" }] },
    stream,
    credentials: {},
    signal: new AbortController().signal,
    log: null,
  } as never);
  return response.text();
}

{
  const text = await run(true);
  const content = text
    .split("\n\n")
    .map((frame) => frame.replace(/^data: /, "").trim())
    .filter((data) => data && data !== "[DONE]")
    .map((data) => JSON.parse(data))
    .map((chunk) => chunk.choices?.[0]?.delta?.content ?? "")
    .join("");
  check(
    "stream: the split character stays whole",
    content === "café ok\n",
    JSON.stringify(content)
  );
  check("stream: no replacement character", !content.includes("�"));
  check("stream: ends with finish_reason stop", text.includes('"finish_reason":"stop"'));
}

{
  const json = JSON.parse(await run(false));
  const content = json?.choices?.[0]?.message?.content;
  check(
    "no stream: the split character stays whole",
    content === "café ok",
    JSON.stringify(content)
  );
}

fs.rmSync(binDir, { recursive: true, force: true });
console.log(failed === 0 ? "auggie utf8: all passed" : `auggie utf8: ${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
