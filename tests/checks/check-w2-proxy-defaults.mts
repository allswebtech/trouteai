// A legacy per-provider proxy lives only in the database. When its row is gone (a backup restore
// from before the proxy was set), the provider has no proxy: the empty defaults the reader starts
// from are fresh for each read, not one object that an earlier write filled in. In-process:
//   DATA_DIR=$(mktemp -d) npx tsx --tsconfig tsconfig.json tests/checks/check-w2-proxy-defaults.mts
import { getDbInstance } from "../../src/lib/db/core.ts";
import { getProxyConfig, getProxyForLevel, setProxyForLevel } from "../../src/lib/db/settings.ts";

let failed = 0;
const check = (name: string, ok: boolean, detail = "") => {
  if (!ok) failed++;
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`);
};

const db = getDbInstance();
const wipe = () => db.prepare("DELETE FROM key_value WHERE namespace = 'proxyConfig'").run();
const proxy = { type: "http", host: "proxy.example", port: "8080", username: "", password: "" };

wipe();
await setProxyForLevel("provider", "alpha", proxy);
await setProxyForLevel("combo", "shop", proxy);
await setProxyForLevel("key", "conn-1", proxy);
check("a provider proxy is stored", (await getProxyForLevel("provider", "alpha"))?.host === "proxy.example");

wipe();
check("with its row gone the provider has no proxy", (await getProxyForLevel("provider", "alpha")) === null);
check("nor the combo", (await getProxyForLevel("combo", "shop")) === null);
check("nor the account", (await getProxyForLevel("key", "conn-1")) === null);
const config = await getProxyConfig();
check(
  "and the whole config reads empty",
  Object.keys(config.providers).length === 0 &&
    Object.keys(config.combos).length === 0 &&
    Object.keys(config.keys).length === 0,
  JSON.stringify(config)
);

process.exit(failed ? 1 : 0);
