// The web fetch (and the page text read for search results) follows a redirect by hand, each hop
// checked as public. With allowRedirect off, safeOutboundFetch answers a redirect by throwing
// REDIRECT_BLOCKED, and fetchUrl turned every throw into "not accessible": a page that moved
// (http to https, a trailing slash, a new path) could never be read. A redirect to a private
// address must still be refused, and a redirect loop must still end. The real web fetch runs
// against a fake fetch set after the imports, on a literal documentation address (no DNS).
// Run from the repository root:
//   sh tests/checks/run.sh check-w2-fetch-redirect.mts
const write = (line: string) => process.stdout.write(line + "\n");
for (const k of ["log", "info", "warn", "debug", "error"] as const) console[k] = () => {};

let failed = 0;
const check = (name: string, ok: boolean, detail = "") => {
  if (!ok) failed++;
  write(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`);
};

const { runWebSearchEmulation } = await import("../../src/sse/handlers/webSearchEmulation.ts");

const HOST = "https://203.0.113.21";
const moved = (location: string) => new Response(null, { status: 302, headers: { location } });
const page = (html: string) =>
  new Response(html, { status: 200, headers: { "content-type": "text/html" } });
const ANSWERS: Record<string, () => Response> = {
  [`${HOST}/old`]: () => moved("/new"),
  [`${HOST}/new`]: () => page("<p>The moved page names version 9.</p>"),
  [`${HOST}/inner`]: () => moved("http://127.0.0.1:9/secret"),
  [`${HOST}/loop`]: () => moved("/loop"),
};

const seen: string[] = [];
const fakeFetch = (async (input: unknown) => {
  const url = String(input instanceof Request ? input.url : input);
  seen.push(url);
  const answer = ANSWERS[url];
  if (!answer) throw new Error("no network in this check");
  return answer();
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
const WF_TOOL = { type: "web_fetch_20250910", name: "web_fetch", max_uses: 2 };

/** One request: the model fetches the URL, then answers; returns the fetch result block. */
async function fetchThrough(url: string) {
  let turn = 0;
  const from = seen.length;
  const res = await runWebSearchEmulation({
    request: {},
    body: {
      model: "kiro/claude-sonnet-5",
      max_tokens: 100,
      messages: [{ role: "user", content: `Read ${url}` }],
      tools: [WF_TOOL],
    },
    callModel: async () =>
      turn++ === 0
        ? json(msg([{ type: "tool_use", id: "toolu_f1", name: "web_fetch", input: { url } }]))
        : json(msg([{ type: "text", text: "done" }])),
  });
  const body = (await res.json().catch(() => null)) as any;
  const result = (body?.content || []).find((b: any) => b.type === "web_fetch_tool_result");
  return { status: res.status, result: result?.content, asked: seen.slice(from) };
}

// 1. A page that moved is read from its new address.
{
  const r = await fetchThrough(`${HOST}/old`);
  check("a moved page: answered", r.status === 200, `status ${r.status}`);
  check(
    "a moved page: the fetch follows the redirect and gives the new page",
    r.result?.type === "web_fetch_result" &&
      String(r.result?.content?.source?.data).includes("version 9"),
    JSON.stringify(r.result)?.slice(0, 160)
  );
  check(
    "a moved page: the result names the new address",
    r.result?.url === `${HOST}/new`,
    String(r.result?.url)
  );
  check(
    "a moved page: the old and then the new address were asked",
    r.asked.join(" ") === `${HOST}/old ${HOST}/new`,
    r.asked.join(" ")
  );
}

// 2. A redirect to a private address is refused; nothing asks that address.
{
  const r = await fetchThrough(`${HOST}/inner`);
  check(
    "a redirect to a private address: refused as not accessible",
    r.result?.type === "web_fetch_tool_result_error" &&
      r.result?.error_code === "url_not_accessible",
    JSON.stringify(r.result)
  );
  check(
    "a redirect to a private address: only the public address was asked",
    r.asked.join(" ") === `${HOST}/inner`,
    r.asked.join(" ")
  );
}

// 3. A redirect loop ends after a few hops.
{
  const r = await fetchThrough(`${HOST}/loop`);
  check(
    "a redirect loop: ends as not accessible",
    r.result?.type === "web_fetch_tool_result_error" &&
      r.result?.error_code === "url_not_accessible",
    JSON.stringify(r.result)
  );
  check("a redirect loop: at most 5 requests", r.asked.length <= 5, `${r.asked.length}`);
}

check("fetch was not replaced after the check set it", globalThis.fetch === fakeFetch);
check(
  "every request went to the fake pages",
  seen.every((u) => u in ANSWERS),
  seen.join(" ")
);
process.exit(failed ? 1 : 0);
