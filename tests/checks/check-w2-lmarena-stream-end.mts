// The LMArena stream read through the shared TLS client (open-sse/services/lmarenaTlsClient.ts
// over tlsClientBase.ts, streamEofPolicy "none": the body passes as it comes and the stream ends
// with the body). The native client hands the body over in chunks; a character of several bytes
// can be cut between two chunks, and every byte must still reach the reader as sent. A stand-in
// for wreq-js serves the body: no network, no native library. Run from the repository root:
//   sh tests/checks/run.sh check-w2-lmarena-stream-end.mts
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

for (const level of ["log", "info", "debug", "warn"] as const) console[level] = () => {};

type Plan = { parts: (string | Buffer)[]; fail?: string };
const plans: Plan[] = [];
const served: string[] = [];
(globalThis as Record<string, unknown>).__wreqStub = { plans, served };

// CommonJS, because the client loads wreq-js with require().
const stubSource = `
const pause = () => new Promise((r) => setTimeout(r, 20));
exports.getProfiles = () => ["chrome_146", "firefox_140"];
exports.createTransport = async () => ({ close() {} });
exports.fetch = async (url) => {
  const { plans, served } = globalThis.__wreqStub;
  served.push(url);
  const plan = plans.shift();
  const parts = plan.parts.map((p) => (typeof p === "string" ? Buffer.from(p, "utf8") : p));
  let index = 0;
  let cancelled = false;
  const body = new ReadableStream({
    async pull(controller) {
      await pause();
      if (cancelled) return;
      if (index < parts.length) {
        controller.enqueue(new Uint8Array(parts[index++]));
        return;
      }
      if (plan.fail) controller.error(new Error(plan.fail));
      else controller.close();
    },
    cancel() {
      cancelled = true;
    },
  });
  return { status: 200, headers: { "content-type": ["text/plain"] }, body };
};
`;
const stubDir = mkdtempSync(join(tmpdir(), "wreq-stub-"));
const stubPath = join(stubDir, "wreq-js-stub.cjs");
writeFileSync(stubPath, stubSource);
process.once("exit", () => rmSync(stubDir, { recursive: true, force: true }));

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === "wreq-js") {
      return { url: pathToFileURL(stubPath).href, format: "commonjs", shortCircuit: true };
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

const URL_EVAL = "https://arena.ai/nextjs-api/stream/create-evaluation";

async function readAll(plan: Plan): Promise<{ bytes: Buffer; error: string | null }> {
  plans.push(plan);
  const result = await tlsFetchLMArena(URL_EVAL, {
    method: "POST",
    body: "{}",
    stream: true,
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
const show = (got: { bytes: Buffer; error: string | null }) =>
  JSON.stringify({ text: got.bytes.toString("utf8"), error: got.error }).slice(0, 200);

{
  const parts = [line({ id: "m1" }), delta("Hello"), delta(" world")];
  const got = await readAll({ parts });
  check(
    "a plain answer: every line arrives and the stream closes with the body",
    got.error === null && got.bytes.toString("utf8") === parts.join(""),
    show(got)
  );
}

{
  // "日本語の答え" as a delta line; the first chunk ends inside the second character.
  const answer = Buffer.from(`${line({ id: "m2" })}${delta("日本語の答え")}`, "utf8");
  const cut = answer.indexOf(Buffer.from("本", "utf8")) + 1;
  const got = await readAll({ parts: [answer.subarray(0, cut), answer.subarray(cut)] });
  check(
    "a character cut between two chunks: every byte arrives as sent",
    got.error === null && got.bytes.equals(answer),
    `${got.bytes.length} of ${answer.length} bytes, ${got.bytes.includes(Buffer.from([0xef, 0xbf, 0xbd])) ? "with" : "without"} U+FFFD, error ${got.error}`
  );
}

{
  // One character spread over three chunks, a byte at a time.
  const answer = Buffer.from(`${line({ id: "m3" })}${delta("€")}`, "utf8");
  const at = answer.indexOf(Buffer.from("€", "utf8"));
  const got = await readAll({
    parts: [answer.subarray(0, at + 1), answer.subarray(at + 1, at + 2), answer.subarray(at + 2)],
  });
  check(
    "a character spread over three chunks: every byte arrives as sent",
    got.error === null && got.bytes.equals(answer),
    `${got.bytes.length} of ${answer.length} bytes, error ${got.error}`
  );
}

{
  const parts = [line({ id: "m4" }), delta("an answer with [DONE] in it"), "[DONE]\n"];
  const got = await readAll({ parts });
  check(
    "no end marker: a [DONE] line is answer text and passes, the stream ends with the body",
    got.error === null && got.bytes.toString("utf8") === parts.join(""),
    show(got)
  );
}

{
  const parts = [line({ id: "m5" }), delta("Half an answer")];
  const got = await readAll({ parts, fail: "connection reset" });
  check(
    "a body that fails after part of the answer: the stream ends in an error",
    got.error !== null && got.bytes.toString("utf8") === parts.join(""),
    show(got)
  );
}

check(
  "every request went to the wreq-js stand-in, none elsewhere",
  served.length === 5 && served.every((u) => u === URL_EVAL) && plans.length === 0,
  `served ${served.length}, unused plans ${plans.length}`
);

process.exit(failed > 0 ? 1 : 0);
