// A URL in the conversation that ends in a long run of end punctuation (dots, commas, ...) took
// time growing with the square of that run to tidy, with the event loop blocked: one request with
// a web search or web fetch tool, on a model TRouteAI runs the tool for, froze the whole gateway
// (about 4 s at 40 000 dots, 100 s at 200 000). A fetched page with such a URL did the same.
// Ordinary URLs must be tidied as before: end punctuation cut, inner dots kept. Fake model and
// fake web fetch; fetch is replaced after the imports. Run from the repository root:
//   sh tests/checks/run.sh check-w2-url-trim.mts
const write = (line: string) => process.stdout.write(line + "\n");
for (const k of ["log", "info", "warn", "debug", "error"] as const) console[k] = () => {};

let failed = 0;
const check = (name: string, ok: boolean, detail = "") => {
  if (!ok) failed++;
  write(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`);
};

const { runWebSearchEmulation } = await import("../../src/sse/handlers/webSearchEmulation.ts");

const seen: string[] = [];
const fakeFetch = (async (input: unknown) => {
  seen.push(String(input instanceof Request ? input.url : input));
  throw new Error("no network in this check");
}) as typeof fetch;
globalThis.fetch = fakeFetch;

const json = (v: unknown) =>
  new Response(JSON.stringify(v), { status: 200, headers: { "content-type": "application/json" } });
const msg = (content: unknown[]) => ({
  id: "msg_1",
  type: "message",
  role: "assistant",
  model: "claude-sonnet-5",
  content,
  stop_reason: content.some((b: any) => b.type === "tool_use") ? "tool_use" : "end_turn",
  stop_sequence: null,
  usage: { input_tokens: 10, output_tokens: 1 },
});
function scriptedModel(turns: Array<() => unknown>) {
  let n = 0;
  return async () => json(turns[Math.min(n++, turns.length - 1)]());
}
const answer = () => msg([{ type: "text", text: "done" }]);
const fetchCall = (urls: string[]) => () =>
  msg(
    urls.map((url, i) => ({
      type: "tool_use",
      id: `toolu_f${i}`,
      name: "web_fetch",
      input: { url },
    }))
  );

const WS_TOOL = { type: "web_search_20250305", name: "web_search", max_uses: 2 };
const WF_TOOL = { type: "web_fetch_20250910", name: "web_fetch", max_uses: 5 };
const LIMIT_MS = 1500;
const longUrl = "https://example.org/a" + ".".repeat(60_000) + "x";
const noSearch = async () => {
  throw new Error("no search in this check");
};

// 1. The URL is in the user's message.
{
  const t = Date.now();
  const res = await runWebSearchEmulation({
    request: {},
    body: {
      model: "kiro/claude-sonnet-5",
      max_tokens: 100,
      messages: [{ role: "user", content: `Look at ${longUrl} please` }],
      tools: [WS_TOOL],
    },
    callModel: scriptedModel([answer]),
    search: noSearch,
  });
  const ms = Date.now() - t;
  check("a user URL with a long dot run: answered", res.status === 200, `status ${res.status}`);
  check(`a user URL with a long dot run: under ${LIMIT_MS} ms`, ms < LIMIT_MS, `${ms} ms`);
}

// 2. The URL is on a page the web fetch opened.
{
  const t = Date.now();
  const res = await runWebSearchEmulation({
    request: {},
    body: {
      model: "kiro/claude-sonnet-5",
      max_tokens: 100,
      messages: [{ role: "user", content: "Read https://example.org/guide" }],
      tools: [WF_TOOL],
    },
    callModel: scriptedModel([fetchCall(["https://example.org/guide"]), answer]),
    fetch: async (url: string) => ({ ok: true, url, title: "Guide", text: `See ${longUrl}` }),
  });
  const ms = Date.now() - t;
  check("a fetched page with a long dot run: answered", res.status === 200, `status ${res.status}`);
  check(`a fetched page with a long dot run: under ${LIMIT_MS} ms`, ms < LIMIT_MS, `${ms} ms`);
}

// 3. Ordinary URLs: end punctuation cut, inner dots kept; a URL never named is not fetched.
{
  const fetched: string[] = [];
  const res = await runWebSearchEmulation({
    request: {},
    body: {
      model: "kiro/claude-sonnet-5",
      max_tokens: 100,
      messages: [
        {
          role: "user",
          content:
            "Read (https://example.org/guide). Then https://example.org/v1.2/notes?, and " +
            "https://Example.org/Q!?);",
        },
      ],
      tools: [WF_TOOL],
    },
    callModel: scriptedModel([
      fetchCall([
        "https://example.org/guide",
        "https://example.org/v1.2/notes",
        "https://example.org/q",
        "https://example.org/other",
      ]),
      answer,
    ]),
    fetch: async (url: string) => {
      fetched.push(url);
      return { ok: true, url, title: "", text: "page" };
    },
  });
  check("ordinary URLs: answered", res.status === 200, `status ${res.status}`);
  check(
    "ordinary URLs: the three named URLs are fetched, the unnamed one is not",
    fetched.join(" ") ===
      "https://example.org/guide https://example.org/v1.2/notes https://example.org/q",
    fetched.join(" ")
  );
}

check("fetch was not replaced after the check set it", globalThis.fetch === fakeFetch);
check("no request left the process", seen.length === 0, seen.join(" "));
process.exit(failed ? 1 : 0);
