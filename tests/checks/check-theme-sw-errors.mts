// The dashboard's service worker never turns a failed or aborted request into a rejected
// respondWith or an unhandled rejection: requests that are neither a page nor a static asset
// (RSC and prefetch fetches) are left to the browser, a failed cache write is ignored, a failed
// network read falls back to the cache or to a network-error response, and activate keeps only
// the current cache. Runs public/sw.js in a sandbox with a stand-in `self` and `caches`.
// Run from the repository root:
//   DATA_DIR=$(mktemp -d) npx tsx --tsconfig tsconfig.json tests/checks/check-theme-sw-errors.mts
process.on("warning", () => {});
import fs from "node:fs";
import vm from "node:vm";

let failed = 0;
const check = (name: string, ok: boolean, detail = "") => {
  if (!ok) failed++;
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`);
};

let unhandled = 0;
process.on("unhandledRejection", () => {
  unhandled++;
});

type Behaviour = {
  fetch: (url: string) => Promise<Response>;
  match: (url: string) => Promise<Response | undefined>;
  put: () => Promise<void>;
  keys: string[];
};
const origin = "http://localhost:20017";
const source = fs.readFileSync(new URL("../../public/sw.js", import.meta.url), "utf8");

function load(behaviour: Behaviour) {
  const listeners: Record<string, (event: unknown) => void> = {};
  const deleted: string[] = [];
  let claimed = false;
  const self = {
    location: { origin, href: `${origin}/sw.js?v=build-2` },
    addEventListener: (type: string, fn: (event: unknown) => void) => {
      listeners[type] = fn;
    },
    skipWaiting: () => Promise.resolve(),
    clients: {
      claim: () => {
        claimed = true;
        return Promise.resolve();
      },
    },
    registration: { showNotification: () => Promise.resolve() },
  };
  const toUrl = (r: unknown) => (typeof r === "string" ? r : (r as { url: string }).url);
  const sandbox = {
    self,
    caches: {
      open: async () => ({
        addAll: async () => {},
        put: () => behaviour.put(),
        keys: async () => [],
        delete: async () => true,
      }),
      keys: async () => behaviour.keys,
      match: (r: unknown) => behaviour.match(toUrl(r)),
      delete: async (name: string) => {
        deleted.push(name);
        return true;
      },
    },
    fetch: (r: unknown) => behaviour.fetch(toUrl(r)),
    URL,
    Response,
    clients: self.clients,
    console,
  };
  vm.runInNewContext(source, sandbox);
  return { listeners, deleted, claimed: () => claimed };
}

const ok = () => Promise.resolve(new Response("ok", { status: 200 }));
const offline = () => Promise.reject(new TypeError("Failed to fetch"));
const nothing = () => Promise.resolve(undefined);
const base: Behaviour = { fetch: ok, match: nothing, put: async () => {}, keys: [] };

// Dispatches one GET; returns whether the worker answered it and, if so, the settled answer.
async function dispatch(
  behaviour: Behaviour,
  path: string,
  mode: string,
  destination: string
): Promise<{ handled: boolean; rejected: boolean; response?: Response }> {
  const { listeners } = load(behaviour);
  let answer: Promise<unknown> | null = null;
  listeners.fetch({
    request: { method: "GET", url: `${origin}${path}`, mode, destination },
    respondWith: (p: Promise<unknown>) => {
      answer = Promise.resolve(p);
    },
  });
  if (!answer) return { handled: false, rejected: false };
  try {
    return { handled: true, rejected: false, response: (await answer) as Response };
  } catch {
    return { handled: true, rejected: true };
  }
}

// RSC and prefetch fetches: neither a page nor a static asset, so the browser keeps them.
for (const [path, mode] of [
  ["/dashboard?_rsc=abc", "cors"],
  ["/dashboard/providers?_rsc=1", "same-origin"],
  ["/", "cors"],
  ["/manifest.webmanifest", "cors"],
] as const) {
  const r = await dispatch({ ...base, fetch: offline }, path, mode, "");
  check(`left to the browser: ${path} (${mode}, no destination)`, r.handled === false);
}

// Pages still go through the worker; offline they fall back to what was cached.
{
  const r = await dispatch(base, "/dashboard", "navigate", "document");
  check("a page is answered from the network", r.handled && r.response?.status === 200);
}
{
  const cachedHome = new Response("home", { status: 200 });
  const r = await dispatch(
    { ...base, fetch: offline, match: async (u) => (u === "/" ? cachedHome : undefined) },
    "/dashboard/usage",
    "navigate",
    "document"
  );
  check("offline page: the cached home page", r.handled && !r.rejected && r.response === cachedHome);
}
{
  const r = await dispatch({ ...base, fetch: offline }, "/dashboard", "navigate", "document");
  check(
    "offline page with nothing cached: a network error, not a rejection",
    r.handled && !r.rejected && r.response?.type === "error"
  );
}

// Static assets.
{
  const r = await dispatch({ ...base, fetch: offline }, "/icon-512.png", "no-cors", "image");
  check(
    "image offline and not cached: a network error, not a rejection",
    r.handled && !r.rejected && r.response?.type === "error"
  );
}
{
  const cached = new Response("png", { status: 200 });
  let fetched = 0;
  const r = await dispatch(
    {
      ...base,
      fetch: () => {
        fetched++;
        return ok();
      },
      match: async () => cached,
    },
    "/icon-512.png",
    "no-cors",
    "image"
  );
  check("cached image: answered from the cache, no network read", r.response === cached && fetched === 0);
}
{
  const r = await dispatch(
    { ...base, fetch: offline },
    "/_next/static/build-2/chunks/main.js",
    "no-cors",
    "script"
  );
  check(
    "build file offline and not cached: a network error, not a rejection",
    r.handled && !r.rejected && r.response?.type === "error"
  );
}
{
  const r = await dispatch(
    { ...base, match: () => Promise.reject(new Error("cache storage unavailable")) },
    "/icon-192.png",
    "no-cors",
    "image"
  );
  check(
    "cache storage that throws: a network error, not a rejection",
    r.handled && !r.rejected && r.response?.type === "error"
  );
}

// A failed cache write never surfaces: the answer still arrives and nothing is left unhandled.
for (const [path, mode, destination] of [
  ["/dashboard", "navigate", "document"],
  ["/_next/static/build-2/chunks/app.js", "no-cors", "script"],
  ["/apple-touch-icon.png", "no-cors", "image"],
] as const) {
  const before = unhandled;
  const r = await dispatch(
    { ...base, put: () => Promise.reject(new DOMException("quota", "QuotaExceededError")) },
    path,
    mode,
    destination
  );
  await new Promise((resolve) => setTimeout(resolve, 20));
  check(
    `cache write fails (quota): ${path} still answered, no unhandled rejection`,
    r.response?.status === 200 && unhandled === before,
    `unhandled ${unhandled - before}`
  );
}

// Many requests at once, half of them failing: every one settles.
{
  const results = await Promise.all(
    Array.from({ length: 200 }, (_, i) =>
      dispatch(
        { ...base, fetch: i % 2 ? offline : ok },
        `/icons/i${i}.png`,
        "no-cors",
        "image"
      )
    )
  );
  check(
    "200 requests at once, half offline: none rejected",
    results.every((r) => r.handled && !r.rejected)
  );
}

// Activate keeps the current cache only and takes the open pages.
{
  const name = /CACHE_NAME\s*=\s*"([^"]+)"/.exec(source)?.[1] ?? "";
  const sw = load({ ...base, keys: ["trouteai-pwa-v2", name, "trouteai-pwa-v3"] });
  let done: Promise<unknown> = Promise.resolve();
  sw.listeners.activate({ waitUntil: (p: Promise<unknown>) => (done = p) });
  await done;
  check(
    "activate drops every other cache and keeps the current one",
    sw.deleted.length === 2 && !sw.deleted.includes(name) && sw.claimed(),
    sw.deleted.join(",")
  );
}

check("no unhandled rejection in the whole run", unhandled === 0, String(unhandled));
console.log(failed === 0 ? "PASS  check-theme-sw-errors" : `FAIL  ${failed} case(s)`);
process.exit(failed === 0 ? 0 : 1);
