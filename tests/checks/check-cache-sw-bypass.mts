// The dashboard's service worker never handles (or caches) the client API aliases (/v1, /v1beta,
// /models, /chat, /responses, /codex, ...) or the sign-in pages (/callback, /login, ...), in any
// letter case, while dashboard pages and static assets still go through it. Runs public/sw.js in
// a sandbox with a stand-in `self`.
// Run from the repository root:
//   DATA_DIR=$(mktemp -d) npx tsx --tsconfig tsconfig.json tests/checks/check-cache-sw-bypass.mts
process.on("warning", () => {});
import fs from "node:fs";
import vm from "node:vm";

let failed = 0;
const check = (name: string, ok: boolean, detail = "") => {
  if (!ok) failed++;
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`);
};

const listeners: Record<string, (event: unknown) => void> = {};
const origin = "http://localhost:20017";
const self = {
  location: { origin, href: `${origin}/sw.js` },
  addEventListener: (type: string, fn: (event: unknown) => void) => {
    listeners[type] = fn;
  },
  skipWaiting: () => Promise.resolve(),
  clients: { claim: () => Promise.resolve() },
  registration: { showNotification: () => Promise.resolve() },
};
const sandbox = {
  self,
  caches: {
    open: async () => ({ addAll: async () => {}, put: async () => {}, keys: async () => [] }),
    keys: async () => [],
    match: async () => undefined,
    delete: async () => true,
  },
  fetch: async () => new Response("ok"),
  URL,
  Response,
  clients: self.clients,
  console,
};
vm.runInNewContext(
  fs.readFileSync(new URL("../../public/sw.js", import.meta.url), "utf8"),
  sandbox
);
check("the worker registers a fetch handler", typeof listeners.fetch === "function");

const handled = (path: string, mode = "navigate", destination = "document") => {
  let responded = false;
  listeners.fetch({
    request: { method: "GET", url: `${origin}${path}`, mode, destination },
    respondWith: (p: Promise<unknown>) => {
      responded = true;
      void Promise.resolve(p).catch(() => {});
    },
  });
  return responded;
};

const bypassed = [
  "/v1/models",
  "/V1/chat/completions",
  "/v1",
  "/v1beta/models",
  "/models",
  "/chat/completions",
  "/responses",
  "/Responses/abc",
  "/codex/responses",
  "/anthropic/v1/messages",
  "/openai/v1/models",
  "/api/settings",
  "/API/keys",
  "/callback?code=secret-one-time-code",
  "/Callback",
  "/login",
  "/LOGIN?next=/dashboard",
  "/auth/sso",
  "/connect",
  "/forgot-password",
  "/metrics",
  "/healthz",
  "/dashboard/endpoint",
];
for (const path of bypassed) check(`not handled: ${path}`, handled(path) === false);

const kept: Array<[string, string, string]> = [
  ["/dashboard", "navigate", "document"],
  ["/dashboard/providers", "navigate", "document"],
  ["/", "navigate", "document"],
  ["/_next/static/abc/main.js", "no-cors", "script"],
  ["/icon-512.png", "no-cors", "image"],
];
for (const [path, mode, destination] of kept)
  check(`still handled: ${path}`, handled(path, mode, destination) === true);

check(
  "POST is never handled",
  (() => {
    let responded = false;
    listeners.fetch({
      request: { method: "POST", url: `${origin}/dashboard`, mode: "cors", destination: "" },
      respondWith: () => {
        responded = true;
      },
    });
    return !responded;
  })()
);
check(
  "the cache name changed, so older cached pages are dropped",
  /trouteai-pwa-v4/.test(fs.readFileSync(new URL("../../public/sw.js", import.meta.url), "utf8"))
);

console.log(failed === 0 ? "PASS  check-cache-sw-bypass" : `FAIL  ${failed} case(s)`);
process.exit(failed === 0 ? 0 : 1);
