// A fetched web page made of many "<" signs with no ">" after them held the event loop while its
// tags were stripped (about 14 s for a page of 768 KB): the pattern /<[^>]{0,2000}>/ read up to
// 2000 signs from every "<". Any public page the gateway reads (a web fetch, or one of the pages
// read for search results) froze the whole gateway that long. Ordinary pages must give the model
// the same text as before, byte for byte. The real web fetch runs against a fake fetch set after
// the imports, on a literal documentation address (no DNS). Run from the repository root:
//   sh tests/checks/run.sh check-w2-page-tags.mts
const write = (line: string) => process.stdout.write(line + "\n");
for (const k of ["log", "info", "warn", "debug", "error"] as const) console[k] = () => {};

let failed = 0;
const check = (name: string, ok: boolean, detail = "") => {
  if (!ok) failed++;
  write(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`);
};

const { runWebSearchEmulation } = await import("../../src/sse/handlers/webSearchEmulation.ts");

const HOST = "https://203.0.113.7";
const PAGES: Record<string, string> = {
  [`${HOST}/plain`]: [
    '<p>Hello <b>world</b></p><div class="x">A &amp; B</div>',
    "if a < b and c > d, <i>x</i> end",
    "x <y <z> w",
    "<" + "a".repeat(2000) + "> one",
    "<" + "a".repeat(2001) + "> two",
    "<" + "a".repeat(2000) + "<b> three",
  ].join("<br>"),
  [`${HOST}/signs`]: "<".repeat(300_000),
};
const PLAIN_TEXT = [
  "Hello world",
  "A & B",
  "if a d, x end",
  "x w",
  "one",
  "<" + "a".repeat(2001) + "> two",
  "<" + "a".repeat(2000) + " three",
].join("\n");

const seen: string[] = [];
const fakeFetch = (async (input: unknown) => {
  const url = String(input instanceof Request ? input.url : input);
  seen.push(url);
  const page = PAGES[url];
  if (page === undefined) throw new Error("no network in this check");
  return new Response(page, { status: 200, headers: { "content-type": "text/html" } });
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
const LIMIT_MS = 1500;

/** One request: the model fetches the URL, then answers; returns the text the model was given. */
async function fetchThrough(url: string) {
  const given: string[] = [];
  let turn = 0;
  const t = Date.now();
  const res = await runWebSearchEmulation({
    request: {},
    body: {
      model: "kiro/claude-sonnet-5",
      max_tokens: 100,
      messages: [{ role: "user", content: `Read ${url}` }],
      tools: [WF_TOOL],
    },
    callModel: async (body: any) => {
      if (turn++ === 0) {
        return json(msg([{ type: "tool_use", id: "toolu_f1", name: "web_fetch", input: { url } }]));
      }
      for (const r of body.messages.at(-1).content) {
        for (const part of Array.isArray(r.content) ? r.content : []) {
          if (part.type === "document") given.push(String(part.source?.data ?? ""));
        }
      }
      return json(msg([{ type: "text", text: "done" }]));
    },
  });
  return { status: res.status, ms: Date.now() - t, given };
}

// 1. A page of "<" signs with no ">".
{
  const r = await fetchThrough(`${HOST}/signs`);
  check("a page of 300 000 '<' signs: answered", r.status === 200, `status ${r.status}`);
  check("a page of 300 000 '<' signs: the model got the page", r.given.length === 1);
  check(`a page of 300 000 '<' signs: under ${LIMIT_MS} ms`, r.ms < LIMIT_MS, `${r.ms} ms`);
}

// 2. Ordinary and odd tags: the same text as before.
{
  const r = await fetchThrough(`${HOST}/plain`);
  check("an ordinary page: answered", r.status === 200, `status ${r.status}`);
  check(
    "an ordinary page: the model gets the same text as before",
    r.given[0] === PLAIN_TEXT,
    JSON.stringify(r.given[0]?.slice(0, 120))
  );
}

check("fetch was not replaced after the check set it", globalThis.fetch === fakeFetch);
check(
  "every request went to the fake pages",
  seen.length === 2 && seen.every((u) => u in PAGES),
  seen.join(" ")
);
process.exit(failed ? 1 : 0);
