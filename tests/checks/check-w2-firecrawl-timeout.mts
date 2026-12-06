// The Firecrawl web fetch (open-sse/executors/firecrawl-fetch.ts) ends a request that takes
// too long by aborting it with an error named "TimeoutError". The catch only knew "AbortError",
// so a timeout came back as a 502 with the internal text "firecrawl-fetch timeout after ...ms"
// instead of the 504 "Firecrawl request timed out" it has for that case. A local server that
// never answers stands in for Firecrawl (FIRECRAWL_BASE_URL, a free port from the system).
// Run from the repository root:
//   sh tests/checks/run.sh check-w2-firecrawl-timeout.mts
import http from "node:http";

import { firecrawlFetch } from "../../open-sse/executors/firecrawl-fetch.ts";

let failed = 0;
function check(name: string, ok: boolean, detail = "") {
  if (!ok) failed++;
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`);
}

const silent = http.createServer(() => {
  // never answers
});
await new Promise<void>((resolve) => silent.listen(0, "127.0.0.1", resolve));
const port = (silent.address() as { port: number }).port;
const answering = http.createServer((req, res) => {
  res.writeHead(200, { "Content-Type": "application/json" });
  res.end(JSON.stringify({ data: { markdown: "# shop" } }));
});
await new Promise<void>((resolve) => answering.listen(0, "127.0.0.1", resolve));
const answeringPort = (answering.address() as { port: number }).port;

const opts = {
  url: "https://example.com/",
  format: "markdown" as const,
  depth: 0,
  includeMetadata: false,
  credentials: {} as never,
};

process.env.FIRECRAWL_TIMEOUT_MS = "200";
process.env.FIRECRAWL_BASE_URL = `http://127.0.0.1:${port}`;
const timedOut = await firecrawlFetch(opts);
check(
  "a Firecrawl that does not answer in time gives 504",
  !timedOut.success && timedOut.status === 504,
  JSON.stringify(timedOut)
);
check(
  "the timeout text is the one meant for the client",
  !timedOut.success && timedOut.error === "Firecrawl request timed out",
  !timedOut.success ? timedOut.error : ""
);

process.env.FIRECRAWL_BASE_URL = `http://127.0.0.1:${answeringPort}`;
const ok = await firecrawlFetch(opts);
check(
  "a Firecrawl that answers gives the page as before",
  ok.success && ok.data.content === "# shop",
  JSON.stringify(ok)
);

silent.closeAllConnections();
silent.close();
answering.close();
process.exit(failed > 0 ? 1 : 0);
