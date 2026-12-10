// A failed combo-list or upstream-proxy-config read is not cached for the 10 s TTL: the next call
// reads again, so a provider set to the upstream proxy is not sent direct for 10 s after one failed
// read, and the failure is logged. A successful read is still cached.
// Run from the repository root:
//   DATA_DIR=$(mktemp -d) npx tsx --tsconfig tsconfig.json tests/checks/check-cache-combo-context.mts
process.on("warning", () => {});

const ctx = await import("../../open-sse/handlers/chatCore/comboContextCache.ts");
const { getDbInstance } = await import("../../src/lib/db/core.ts");
const { upsertUpstreamProxyConfig } = await import("../../src/lib/db/upstreamProxy.ts");

let failed = 0;
const check = (name: string, ok: boolean, detail = "") => {
  if (!ok) failed++;
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`);
};
const db = getDbInstance();
const warns: string[] = [];
const origWarn = console.warn;
console.warn = (...a: unknown[]) => void warns.push(a.map(String).join(" "));

// ── Upstream proxy config ──
ctx.clearUpstreamProxyConfigCache();
db.exec("ALTER TABLE upstream_proxy_config RENAME TO upstream_proxy_config_away");
const failedRead = await ctx.getUpstreamProxyConfigCached("p1");
check(
  "a failed read answers native for this call",
  failedRead.mode === "native" && failedRead.enabled === false
);
check(
  "the failure is logged",
  warns.some((w) => w.includes("[UPSTREAM_PROXY]") && w.includes("p1")),
  JSON.stringify(warns)
);
db.exec("ALTER TABLE upstream_proxy_config_away RENAME TO upstream_proxy_config");
await upsertUpstreamProxyConfig({ providerId: "p1", mode: "cliproxyapi", enabled: true });
const next = await ctx.getUpstreamProxyConfigCached("p1");
check(
  "the next call reads again (not the cached native)",
  next.mode === "cliproxyapi" && next.enabled === true,
  JSON.stringify(next)
);
const missing = await ctx.getUpstreamProxyConfigCached("p-none");
check("a provider with no row is native", missing.mode === "native");
await upsertUpstreamProxyConfig({ providerId: "p-none", mode: "cliproxyapi", enabled: true });
const cachedMissing = await ctx.getUpstreamProxyConfigCached("p-none");
check("a successful 'no row' read is still cached for the TTL", cachedMissing.mode === "native");

// ── Combos ──
ctx.clearCombosCache();
db.exec("ALTER TABLE combos RENAME TO combos_away");
let rejected = false;
try {
  await ctx.getCombosCached();
} catch {
  rejected = true;
}
check("a failed combo read rejects this call", rejected);
db.exec("ALTER TABLE combos_away RENAME TO combos");
// Let the cleanup handler run.
await new Promise((r) => setImmediate(r));
let second: unknown = null;
try {
  second = await ctx.getCombosCached();
} catch (e) {
  second = e;
}
check("the next call reads again and succeeds", Array.isArray(second), String(second));

console.warn = origWarn;
console.log(failed === 0 ? "PASS  check-cache-combo-context" : `FAIL  ${failed} case(s)`);
process.exit(failed === 0 ? 0 : 1);
