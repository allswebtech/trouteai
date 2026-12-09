// /api/cache/stats reports the in-memory semantic cache (the cache requests are answered from),
// not the prompt cache LRU that no request writes: entries, limits and hits move with real
// traffic. DELETE empties that memory cache and leaves the stored entries in the database.
// Both answer 401 without a login when login is required.
// Run from the repository root:
//   DATA_DIR=$(mktemp -d) npx tsx --tsconfig tsconfig.json tests/checks/check-cache-stats-route.mts
process.on("warning", () => {});
for (const k of ["log", "info", "warn", "debug", "error"] as const) console[k] = () => {};

const { updateSettings } = await import("../../src/lib/db/settings.ts");
const semantic = await import("../../src/lib/semanticCache.ts");
const route = await import("../../src/app/api/cache/stats/route.ts");

let failed = 0;
const check = (name: string, ok: boolean, detail = "") => {
  if (!ok) failed++;
  process.stdout.write(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}\n`);
};
const req = (method = "GET") =>
  new Request("http://127.0.0.1/api/cache/stats", { method }) as never;
const stats = async () =>
  (await (await route.GET(req())).json()) as Record<string, number | undefined>;

await updateSettings({ requireLogin: false });

const empty = await stats();
check("starts empty", empty.size === 0 && typeof empty.maxSize === "number", JSON.stringify(empty));

const answer = { id: "a", object: "chat.completion", choices: [{ message: { content: "ok" } }] };
semantic.setCachedResponse("sig-one", "m", answer, 10);
semantic.setCachedResponse("sig-two", "m", answer, 10);
const filled = await stats();
check("written entries show in size", filled.size === 2, JSON.stringify(filled));

semantic.getCachedResponse("sig-one");
semantic.getCachedResponse("sig-unknown");
const read = await stats();
check("a read hit counts", (read.hits ?? 0) >= 1, JSON.stringify(read));
check("a miss counts", (read.misses ?? 0) >= 1);
check("hit rate is a number", typeof read.hitRate === "number");
check(
  "the same figures as the semantic cache itself",
  JSON.stringify(read) === JSON.stringify(semantic.getMemoryCacheStats())
);

const del = await route.DELETE(req("DELETE"));
check("DELETE answers ok", del.status === 200);
check("DELETE empties the memory cache", (await stats()).size === 0);
check(
  "DELETE keeps the stored entries",
  semantic.getCacheStats().dbEntries === 2,
  JSON.stringify(semantic.getCacheStats())
);
check(
  "a stored entry is still served after the memory clear",
  semantic.getCachedResponse("sig-two") !== null
);

await updateSettings({ requireLogin: true });
const noLogin = new Request("http://10.1.2.3/api/cache/stats") as never;
check("GET without a login is refused", (await route.GET(noLogin)).status === 401);
check(
  "DELETE without a login is refused",
  (
    await route.DELETE(
      new Request("http://10.1.2.3/api/cache/stats", { method: "DELETE" }) as never
    )
  ).status === 401
);

if (failed === 0) process.stdout.write("PASS  all cache stats route checks\n");
process.exit(failed ? 1 : 0);
