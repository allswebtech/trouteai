// The Grok stream read from the TLS client's output file (open-sse/services/grokTlsClient.ts,
// tailFile). The native library writes the answer to the file and, once the body has ended,
// writes the end marker ("[DONE]" for Grok) after it. An answer that itself contains "[DONE]"
// (an answer about server-sent events, for example) must reach the reader whole; the marker
// written after the body must not. A stand-in for tls-client-node writes the file the same
// way: no network, no native library. Run from the repository root:
//   sh tests/checks/run.sh check-w2-grok-stream-end.mts
import { appendFile, writeFile } from "node:fs/promises";
import { registerHooks } from "node:module";

for (const level of ["log", "info", "debug", "warn"] as const) console[level] = () => {};

type Plan = { parts: string[]; trailer: string | null; fail?: string };
const plans: Plan[] = [];
(globalThis as Record<string, unknown>).__grokStreamPlans = plans;
(globalThis as Record<string, unknown>).__grokWrite = { writeFile, appendFile };

const fakeModule = `
export class TLSClient {
  async start() {}
  async stop() {}
  async request(url, opts) {
    const plan = globalThis.__grokStreamPlans.shift();
    const { writeFile, appendFile } = globalThis.__grokWrite;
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

const { tlsFetchGrok } = await import("../../open-sse/services/grokTlsClient.ts");

let failed = 0;
function check(name: string, ok: boolean, detail = "") {
  if (!ok) failed++;
  process.stdout.write(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}\n`);
}

async function readAll(plan: Plan): Promise<{ text: string; error: string | null }> {
  plans.push(plan);
  const result = await tlsFetchGrok("https://grok.com/rest/app-chat/conversations/new", {
    method: "POST",
    body: "{}",
    stream: true,
    streamEofSymbol: "[DONE]",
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
const final = (message: string) =>
  line({ result: { response: { modelResponse: { message } } } });

{
  const parts = [token("Hello"), token(" world"), final("Hello world")];
  const got = await readAll({ parts, trailer: "[DONE]" });
  check(
    "a plain answer: every line arrives, the marker after the body does not",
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
  const got = await readAll({ parts, trailer: "[DONE]" });
  check(
    "an answer that contains [DONE]: every line arrives, the final message too",
    got.error === null && got.text === parts.join(""),
    `${got.text.length} of ${parts.join("").length} characters, error ${got.error}`
  );
}

{
  const parts = [token("Hello"), final("Hello")];
  const got = await readAll({ parts, trailer: null });
  check(
    "no marker at all: the stream closes when the request ends, every line kept",
    got.error === null && got.text === parts.join(""),
    JSON.stringify(got).slice(0, 200)
  );
}

{
  const parts = [token("Half an"), token(" [DONE] answer")];
  const got = await readAll({ parts, trailer: null, fail: "connection reset" });
  check(
    "a request that fails after part of the answer: the stream ends in an error",
    got.error !== null && got.text === parts.join(""),
    JSON.stringify(got).slice(0, 200)
  );
}

// The tail removes its file after the stream has ended; let it finish before the exit.
await new Promise((resolve) => setTimeout(resolve, 200));
process.exit(failed > 0 ? 1 : 0);
