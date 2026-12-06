// The Tavily and TinyFish web fetches (open-sse/executors/tavily-fetch.ts, tinyfish-fetch.ts)
// end a request that takes too long by aborting it with an error named "TimeoutError". fetch
// rejects with that reason, and the catch only knew "AbortError", so a timeout came back as a
// 502 with the internal text "...-fetch timeout after 30000ms" instead of the 504 "... request
// timed out" each has for that case. The 30 s timer is made short here and fetch is a stand-in
// that waits for the abort, as the real fetch does. No network.
// Run from the repository root:
//   sh tests/checks/run.sh check-w2-fetch-timeout.mts
const { tavilyFetch } = await import("../../open-sse/executors/tavily-fetch.ts");
const { tinyfishFetch } = await import("../../open-sse/executors/tinyfish-fetch.ts");

let failed = 0;
function check(name: string, ok: boolean, detail = "") {
  if (!ok) failed++;
  process.stdout.write(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}\n`);
}

const realFetch = globalThis.fetch;
const realSetTimeout = globalThis.setTimeout;
// The 30 s request timer fires after 20 ms; other timers are left alone.
globalThis.setTimeout = ((fn: (...a: unknown[]) => void, ms?: number, ...rest: unknown[]) =>
  realSetTimeout(fn, ms === 30_000 ? 20 : ms, ...rest)) as typeof setTimeout;

const neverAnswers = (async (_url: unknown, init?: RequestInit) =>
  new Promise<Response>((_resolve, reject) => {
    const signal = init?.signal;
    signal?.addEventListener("abort", () => reject(signal.reason), { once: true });
  })) as typeof fetch;

const opts = {
  url: "https://example.com/",
  format: "markdown" as const,
  includeMetadata: false,
  credentials: { apiKey: "shop-" + "key" } as never,
};

try {
  globalThis.fetch = neverAnswers;
  const t = await tavilyFetch(opts);
  check(
    "a Tavily fetch that does not answer in time gives 504",
    !t.success && t.status === 504,
    JSON.stringify(t)
  );
  check(
    "the Tavily timeout text is the one meant for the client",
    !t.success && t.error === "Tavily request timed out",
    !t.success ? t.error : ""
  );
  const f = await tinyfishFetch(opts);
  check(
    "a TinyFish fetch that does not answer in time gives 504",
    !f.success && f.status === 504,
    JSON.stringify(f)
  );
  check(
    "the TinyFish timeout text is the one meant for the client",
    !f.success && f.error === "TinyFish request timed out",
    !f.success ? f.error : ""
  );

  globalThis.fetch = (async () =>
    new Response(JSON.stringify({ results: [{ raw_content: "# shop", text: "# shop" }] }), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    })) as typeof fetch;
  const t2 = await tavilyFetch(opts);
  check(
    "a Tavily fetch that answers gives the page as before",
    t2.success && t2.data.content === "# shop"
  );
  const f2 = await tinyfishFetch(opts);
  check(
    "a TinyFish fetch that answers gives the page as before",
    f2.success && f2.data.content === "# shop"
  );

  globalThis.fetch = (async () => {
    throw new TypeError("fetch failed");
  }) as typeof fetch;
  const t3 = await tavilyFetch(opts);
  const f3 = await tinyfishFetch(opts);
  check(
    "a connection error is still 502",
    !t3.success && t3.status === 502 && !f3.success && f3.status === 502,
    JSON.stringify([t3, f3])
  );
} finally {
  globalThis.fetch = realFetch;
  globalThis.setTimeout = realSetTimeout;
}
process.exit(failed ? 1 : 0);
