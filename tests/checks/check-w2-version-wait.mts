// The Antigravity client version lookup has a 5 s limit. The timer was cleared as soon as the
// answer's headers arrived, before its body was read, so a release feed that sent headers and
// then stalled held the lookup open, and every Antigravity request awaits that lookup. Now the
// limit covers the body too and the lookup falls back to the built-in version. In-process: a
// local server on a free port the system gives stands in for the release feed.
//
//   DATA_DIR=$(mktemp -d) npx tsx --tsconfig tsconfig.json tests/checks/check-w2-version-wait.mts
import { createServer } from "node:http";

process.on("warning", () => {});

const v = await import("../../open-sse/services/antigravityVersion.ts");

let failed = 0;
const check = (name: string, ok: boolean, detail = "") => {
  if (!ok) failed++;
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`);
};
const within = <T,>(ms: number, p: Promise<T>) =>
  Promise.race([p, new Promise<"open">((r) => setTimeout(() => r("open"), ms).unref())]);

let answer: string | null = null;
const server = createServer((req, res) => {
  res.writeHead(200, { "content-type": "application/json" });
  if (answer === null) {
    res.write("[");
    return; // headers sent, the body never ends
  }
  res.end(answer);
});
await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
const { port } = server.address() as { port: number };
const local: typeof fetch = (_url, init) => fetch(`http://127.0.0.1:${port}/feed`, init);

v.clearAntigravityVersionCaches();
const started = Date.now();
const stalled = await within(9000, v.resolveAntigravityIdeVersion(local));
check(
  "a feed that stalls after its headers ends at the limit with the built-in version",
  stalled === v.ANTIGRAVITY_IDE_FALLBACK_VERSION,
  `${String(stalled)} after ${Date.now() - started} ms`
);

v.clearAntigravityVersionCaches();
answer = JSON.stringify([{ version: "9.3.0" }, { version: "9.2.9" }]);
const ide = await within(9000, v.resolveAntigravityIdeVersion(local));
check("a feed that answers gives its newest version", ide === "9.3.0", String(ide));

// The CLI has its own updater feed, in the same shape as the hub's.
answer = JSON.stringify([{ version: "9.1.0" }, { version: "9.0.4" }]);
const cli = await within(9000, v.resolveAntigravityCliVersion(local));
check("the CLI release feed gives its newest version", cli === "9.1.0", String(cli));

server.closeAllConnections();
server.close();
console.log(failed ? `${failed} failed` : "all passed");
process.exit(failed ? 1 : 0);
