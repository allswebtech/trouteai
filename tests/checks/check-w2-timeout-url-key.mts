// A fetch that times out before the upstream answers names its URL without the query. A Vertex
// express key travels in the query (?key=...), and the timeout text reached the client's 504 body
// (sanitizeErrorMessage hides api_key=, not key=) and the warn log line. The upstream request
// itself still carries the key, and a URL without a query reads as before.
// Run from the repository root:
//   DATA_DIR=$(mktemp -d) npx tsx --tsconfig tsconfig.json tests/checks/check-w2-timeout-url-key.mts
const { VertexExecutor } = await import("../../open-sse/executors/vertex.ts");
const { BaseExecutor } = await import("../../open-sse/executors/base.ts");
const { buildErrorBody, formatProviderError } = await import("../../open-sse/utils/error.ts");

let failed = 0;
const check = (name: string, ok: boolean, detail = "") => {
  if (!ok) failed++;
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`);
};

const guard = setTimeout(() => {
  console.log("FAIL  the check did not finish within 20 s");
  process.exit(1);
}, 20_000);

// Fake fetch, set after the imports: it never answers and rejects only when its signal aborts,
// as fetch does. No request leaves the process.
const calls: string[] = [];
let answerStatus = 0;
globalThis.fetch = ((input: string | URL | Request, init?: RequestInit) => {
  calls.push(String(input instanceof Request ? input.url : input));
  if (answerStatus) return Promise.resolve(new Response("{}", { status: answerStatus }));
  return new Promise((_, reject) => {
    const signal = init?.signal;
    if (!signal) return;
    if (signal.aborted) return reject(signal.reason);
    signal.addEventListener("abort", () => reject(signal.reason), { once: true });
  });
}) as typeof fetch;

// The real Vertex URL builder, pointed at a host that does not exist as a second safety net.
class OfflineVertex extends VertexExecutor {
  buildUrl(model: string, stream: boolean, urlIndex = 0, credentials: unknown = null) {
    return super
      .buildUrl(model, stream, urlIndex, credentials)
      .replace("https://aiplatform.googleapis.com", "https://vertex.example.invalid");
  }
}

const KEY = "made-up-" + "express-key";

async function timeOut(executor: InstanceType<typeof BaseExecutor>, stream: boolean) {
  executor.config = { ...executor.config, timeoutMs: 50 };
  const warns: string[] = [];
  calls.length = 0;
  try {
    await executor.execute({
      model: "gemini-2.5-flash",
      body: { contents: [{ role: "user", parts: [{ text: "hi" }] }] },
      stream,
      credentials: { apiKey: KEY },
      signal: new AbortController().signal,
      log: { warn: (_tag: string, message: string) => warns.push(message) },
    });
    return { error: null as Error | null, warns, calls: [...calls] };
  } catch (error) {
    return { error: error as Error, warns, calls: [...calls] };
  }
}

for (const stream of [false, true]) {
  const label = stream ? "vertex express stream" : "vertex express";
  const { error, warns, calls: sent } = await timeOut(new OfflineVertex(), stream);
  check(`${label}: the fake fetch was used`, sent.length >= 1, `calls ${sent.length}`);
  check(`${label}: the upstream request still carries the key`, sent[0]?.includes(`key=${KEY}`));
  check(`${label}: a timeout error`, error?.name === "TimeoutError", String(error?.name));
  const message = String(error?.message ?? "");
  check(`${label}: timeout text has no key`, !message.includes(KEY), message);
  check(
    `${label}: timeout text still names the host and model`,
    message.includes("vertex.example.invalid") && message.includes("gemini-2.5-flash"),
    message
  );
  const clientBody = JSON.stringify(
    buildErrorBody(504, formatProviderError(error ?? new Error(""), "vertex", "m", 504))
  );
  check(`${label}: client 504 body has no key`, !clientBody.includes(KEY), clientBody);
  check(
    `${label}: warn log has no key`,
    warns.length > 0 && warns.every((w) => !w.includes(KEY)),
    warns.join(" | ")
  );
}

{
  // A key the upstream refuses: the 401 warn line names the URL, without the key.
  // A 429: the same-URL retry debug lines name the URL, without the key.
  const savedDelay = BaseExecutor.RETRY_CONFIG.delayMs;
  BaseExecutor.RETRY_CONFIG.delayMs = 10;
  for (const status of [401, 429]) {
    answerStatus = status;
    const lines: string[] = [];
    const keep = (_tag: string, message: string) => lines.push(message);
    const { response } = (await new OfflineVertex().execute({
      model: "gemini-2.5-flash",
      body: { contents: [{ role: "user", parts: [{ text: "hi" }] }] },
      stream: false,
      credentials: { apiKey: KEY, connectionId: "connection-example" },
      signal: new AbortController().signal,
      log: { warn: keep, debug: keep },
    })) as { response: Response };
    answerStatus = 0;
    check(
      `vertex express ${status}: the client still gets the ${status}`,
      response.status === status
    );
    check(
      `vertex express ${status}: log lines name the host, without the key`,
      lines.some((w) => w.includes("vertex.example.invalid")) &&
        lines.every((w) => !w.includes(KEY)),
      lines.join(" | ")
    );
  }
  BaseExecutor.RETRY_CONFIG.delayMs = savedDelay;
}

{
  const plainUrl = "https://api.example.invalid/v1/chat/completions";
  const executor = new BaseExecutor("example-provider", { baseUrl: plainUrl });
  const { error } = await timeOut(executor, false);
  check(
    "url without a query: timeout text reads as before",
    error?.message === `Fetch timeout after 50ms on ${plainUrl}`,
    String(error?.message)
  );
}

clearTimeout(guard);
console.log(failed === 0 ? "timeout url key: all passed" : `timeout url key: ${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
