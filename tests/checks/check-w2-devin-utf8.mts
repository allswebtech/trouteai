// The Devin CLI executor (open-sse/executors/devin-cli.ts) reads the program's stdout chunk by
// chunk. It decoded each chunk on its own, so a character whose UTF-8 bytes fell into two
// chunks came out as replacement characters ("café" became "caf��"). A fake `devin` program,
// written into the check's throwaway DATA_DIR and named by CLI_DEVIN_BIN, cuts its answer
// inside the "é". Run from the repository root:
//   sh tests/checks/run.sh check-w2-devin-utf8.mts
import fs from "node:fs";
import path from "node:path";

for (const level of ["log", "info", "debug", "warn"] as const) console[level] = () => {};
const { DevinCliExecutor } = await import("../../open-sse/executors/devin-cli.ts");

let failed = 0;
function check(name: string, ok: boolean, detail = "") {
  if (!ok) failed++;
  process.stdout.write(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}\n`);
}

const dir = fs.mkdtempSync(path.join(process.env.DATA_DIR || process.cwd(), "devin-"));
const fake = path.join(dir, "devin");
// A minimal ACP agent: answers initialize and session/new, then streams one text chunk whose
// bytes are written in two parts, cut inside "é", and ends the turn.
fs.writeFileSync(
  fake,
  [
    "#!/usr/bin/env node",
    'let buf = "";',
    'process.stdin.on("data", (d) => {',
    "  buf += d;",
    "  let nl;",
    '  while ((nl = buf.indexOf("\\n")) >= 0) {',
    "    const msg = JSON.parse(buf.slice(0, nl));",
    "    buf = buf.slice(nl + 1);",
    '    const reply = (result) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result }) + "\\n");',
    '    if (msg.method === "initialize") reply({});',
    '    else if (msg.method === "session/new") reply({ sessionId: "s1" });',
    '    else if (msg.method === "session/prompt") {',
    "      const line = Buffer.from(JSON.stringify({",
    '        jsonrpc: "2.0", method: "session/update",',
    '        params: { update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "café" } } },',
    '      }) + "\\n");',
    '      const cut = line.indexOf(Buffer.from("é")) + 1;',
    "      process.stdout.write(line.subarray(0, cut));",
    "      setTimeout(() => {",
    "        process.stdout.write(line.subarray(cut));",
    '        setTimeout(() => reply({ stopReason: "end_turn" }), 50);',
    "      }, 150);",
    "    }",
    "  }",
    "});",
    "",
  ].join("\n")
);
fs.chmodSync(fake, 0o755);
process.env.CLI_DEVIN_BIN = fake;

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
const contents = [...text.matchAll(/"content":"([^"]*)"/g)].map((m) => m[1]).join("");
check(
  "the fake program answered and the stream ended",
  !error && text.includes('"finish_reason":"stop"') && text.endsWith("data: [DONE]\n\n"),
  String(error ?? "")
);
check(
  "a character cut between two chunks stays whole",
  contents === "café",
  JSON.stringify(contents)
);

process.exit(failed > 0 ? 1 : 0);
