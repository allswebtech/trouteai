// The Grok stream read through the shared TLS client (open-sse/services/grokTlsClient.ts over
// tlsClientBase.ts, streamEofPolicy "exclude"). The native client hands the body over in chunks;
// a line that is the end marker ("[DONE]" or "data: [DONE]") ends the stream and is left out.
// An answer that itself contains "[DONE]" (an answer about server-sent events, for example)
// must reach the reader whole. A stand-in for wreq-js serves the body: no network, no native
// library. Run from the repository root:
//   sh tests/checks/run.sh check-w2-grok-stream-end.mts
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
  return { status: 200, headers: { "content-type": ["application/x-ndjson"] }, body };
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

const { tlsFetchGrok } = await import("../../open-sse/services/grokTlsClient.ts");

let failed = 0;
function check(name: string, ok: boolean, detail = "") {
  if (!ok) failed++;
  process.stdout.write(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}\n`);
}

const URL_NEW = "https://grok.com/rest/app-chat/conversations/new";

async function readAll(plan: Plan): Promise<{ text: string; error: string | null }> {
  plans.push(plan);
  const result = await tlsFetchGrok(URL_NEW, {
    method: "POST",
    body: "{}",
    stream: true,
    timeoutMs: 5_000,
  });
  if (!result.body) return { text: result.text ?? "", error: `no stream, status ${result.status}` };
  const reader = result.body.getReader();
  const decoder = new TextDecoder();
  let text = "";
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      text += decoder.decode(value, { stream: true });
    }
  } catch (error) {
    return { text, error: (error as Error).message };
  }
  return { text: text + decoder.decode(), error: null };
}

const line = (value: unknown) => `${JSON.stringify(value)}\n`;
const token = (t: string) => line({ result: { response: { token: t, isThinking: false } } });
const final = (message: string) => line({ result: { response: { modelResponse: { message } } } });

{
  const parts = [token("Hello"), token(" world"), final("Hello world")];
  const got = await readAll({ parts: [...parts, "[DONE]"] });
  check(
    "a plain answer: every line arrives, the [DONE] line after the body does not",
    got.error === null && got.text === parts.join(""),
    JSON.stringify(got).slice(0, 200)
  );
}

{
  const answer = "The stream ends with a line `data: [DONE]` and then the server closes it.";
  const parts = [
    token("The stream ends with a line `data: "),
    token("[DONE]"),
    token("` and then the server closes it."),
    final(answer),
  ];
  const got = await readAll({ parts: [...parts, "[DONE]\n"] });
  check(
    "an answer that contains [DONE]: every line arrives, the final message too",
    got.error === null && got.text === parts.join(""),
    `${got.text.length} of ${parts.join("").length} characters, error ${got.error}`
  );
}

{
  const parts = [token("Hello"), final("Hello")];
  const got = await readAll({ parts: [...parts, "data: [DONE]\n", token("after the end")] });
  check(
    "a data: [DONE] line ends the stream: the marker and anything after it are left out",
    got.error === null && got.text === parts.join(""),
    JSON.stringify(got).slice(0, 200)
  );
}

{
  const parts = [token("Hello"), final("Hello")];
  const got = await readAll({ parts: [...parts, "[DO", "NE]\n"] });
  check(
    "a [DONE] line cut between two chunks still ends the stream, marker left out",
    got.error === null && got.text === parts.join(""),
    JSON.stringify(got).slice(0, 200)
  );
}

{
  const parts = [token("Hello"), final("Hello")];
  const got = await readAll({ parts });
  check(
    "no marker at all: the stream closes when the body ends, every line kept",
    got.error === null && got.text === parts.join(""),
    JSON.stringify(got).slice(0, 200)
  );
}

{
  const parts = [token("Half an"), token(" [DONE] answer")];
  const got = await readAll({ parts, fail: "connection reset" });
  check(
    "a body that fails after part of the answer: the stream ends in an error",
    got.error !== null && got.text === parts.join(""),
    JSON.stringify(got).slice(0, 200)
  );
}

check(
  "every request went to the wreq-js stand-in, none elsewhere",
  served.length === 6 && served.every((u) => u === URL_NEW) && plans.length === 0,
  `served ${served.length}, unused plans ${plans.length}`
);

process.exit(failed > 0 ? 1 : 0);
