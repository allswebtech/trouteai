// The LMArena stream read from the TLS client's output file (open-sse/services/lmarenaTlsClient.ts,
// tailFile). The native library writes the answer to the file and, once the body has ended, writes
// the end marker after it. The tail reads the file in pieces; a character of several bytes can be
// cut between two pieces. When the marker arrives in the same piece as the rest of such a
// character, every byte must still reach the reader as sent. A stand-in for tls-client-node writes
// the file the same way: no network, no native library. Run from the repository root:
//   sh tests/checks/run.sh check-w2-lmarena-stream-end.mts
import { appendFile, writeFile } from "node:fs/promises";
import { registerHooks } from "node:module";

for (const level of ["log", "info", "debug", "warn"] as const) console[level] = () => {};

const MARKER = "__TROUTEAI_LMARENA_EOF_NEVER__";

type Plan = { parts: (string | Buffer)[]; trailer: string | null; fail?: string };
const plans: Plan[] = [];
(globalThis as Record<string, unknown>).__arenaStreamPlans = plans;
(globalThis as Record<string, unknown>).__arenaWrite = { writeFile, appendFile };

const fakeModule = `
export class TLSClient {
  async start() {}
  async stop() {}
  async request(url, opts) {
    const plan = globalThis.__arenaStreamPlans.shift();
    const { writeFile, appendFile } = globalThis.__arenaWrite;
    const pause = () => new Promise((r) => setTimeout(r, 40));
    await writeFile(opts.streamOutputPath, "");
    for (const part of plan.parts) {
      await appendFile(opts.streamOutputPath, part);
      await pause();
    }
    if (plan.fail) throw new Error(plan.fail);
    if (plan.trailer !== null) await appendFile(opts.streamOutputPath, plan.trailer);
    return { status: 200, headers: {}, body: "" };
  }
}
export default { TLSClient };
`;

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === "tls-client-node") {
      return {
        url: `data:text/javascript,${encodeURIComponent(fakeModule)}`,
        format: "module",
        shortCircuit: true,
      };
    }
    return nextResolve(specifier, context);
  },
});

const { tlsFetchLMArena } = await import("../../open-sse/services/lmarenaTlsClient.ts");

let failed = 0;
function check(name: string, ok: boolean, detail = "") {
  if (!ok) failed++;
  process.stdout.write(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}\n`);
}

async function readAll(plan: Plan): Promise<{ bytes: Buffer; error: string | null }> {
  plans.push(plan);
  const result = await tlsFetchLMArena("https://arena.ai/nextjs-api/stream/create-evaluation", {
    method: "POST",
    body: "{}",
    stream: true,
    streamEofSymbol: MARKER,
    timeoutMs: 5_000,
  });
  if (!result.body) {
    return { bytes: Buffer.from(result.text ?? ""), error: `no stream, status ${result.status}` };
  }
  const reader = result.body.getReader();
  const chunks: Buffer[] = [];
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      chunks.push(Buffer.from(value));
    }
  } catch (error) {
    return { bytes: Buffer.concat(chunks), error: (error as Error).message };
  }
  return { bytes: Buffer.concat(chunks), error: null };
}

const line = (value: unknown) => `${JSON.stringify(value)}\n`;
const delta = (text: string) => `a0:${JSON.stringify(text)}\n`;

{
  const parts = [line({ id: "m1" }), delta("Hello"), delta(" world")];
  const got = await readAll({ parts, trailer: MARKER });
  check(
    "a plain answer: every line arrives, the marker after the body does not",
    got.error === null && got.bytes.toString("utf8") === parts.join(""),
    JSON.stringify({ text: got.bytes.toString("utf8"), error: got.error }).slice(0, 200)
  );
}

{
  // "日本語の答え" as a delta line; the first piece ends inside the second character.
  const answer = Buffer.from(`${line({ id: "m2" })}${delta("日本語の答え")}`, "utf8");
  const cut = answer.indexOf(Buffer.from("本", "utf8")) + 1;
  const first = answer.subarray(0, cut);
  const rest = Buffer.concat([answer.subarray(cut), Buffer.from(MARKER, "utf8")]);
  const got = await readAll({ parts: [first, rest], trailer: null });
  check(
    "a character cut between two reads, the marker in the second: every byte arrives as sent",
    got.error === null && got.bytes.equals(answer),
    `${got.bytes.length} of ${answer.length} bytes, ${got.bytes.includes(Buffer.from([0xef, 0xbf, 0xbd])) ? "with" : "without"} U+FFFD, error ${got.error}`
  );
}

{
  const parts = [line({ id: "m3" }), delta("Hello")];
  const got = await readAll({ parts, trailer: null });
  check(
    "no marker at all: the stream closes when the request ends, every line kept",
    got.error === null && got.bytes.toString("utf8") === parts.join(""),
    JSON.stringify({ text: got.bytes.toString("utf8"), error: got.error }).slice(0, 200)
  );
}

{
  const parts = [line({ id: "m4" }), delta("Half an answer")];
  const got = await readAll({ parts, trailer: null, fail: "connection reset" });
  check(
    "a request that fails after part of the answer: the stream ends in an error",
    got.error !== null && got.bytes.toString("utf8") === parts.join(""),
    JSON.stringify({ text: got.bytes.toString("utf8"), error: got.error }).slice(0, 200)
  );
}

// The tail removes its file after the stream has ended; let it finish before the exit.
await new Promise((resolve) => setTimeout(resolve, 200));
process.exit(failed > 0 ? 1 : 0);
