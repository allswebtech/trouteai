// A free proxy is put into the proxy pool once. The add-to-pool routes look at "in pool" before
// a connectivity test of up to five seconds, so two clicks on one proxy both reach the promote
// step; the second must answer with the pool entry of the first instead of adding another one.
// In-process, no server, no network.
//
//   DATA_DIR=$(mktemp -d) npx tsx --tsconfig tsconfig.json tests/checks/check-w2-free-proxy-pool.mts
import { getDbInstance } from "../../src/lib/db/core.ts";
import {
  getFreeProxyById,
  promoteFreeProxyToPool,
  upsertFreeProxy,
} from "../../src/lib/db/freeProxies.ts";

let failed = 0;
const check = (name: string, ok: boolean, detail = "") => {
  if (!ok) failed++;
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`);
};

const db = getDbInstance() as unknown as {
  prepare: (sql: string) => {
    get: (...a: unknown[]) => unknown;
    run: (...a: unknown[]) => unknown;
  };
};
const registryRows = (host: string) =>
  (db.prepare("SELECT COUNT(*) AS n FROM proxy_registry WHERE host = ?").get(host) as { n: number })
    .n;

const { id } = await upsertFreeProxy({
  source: "proxifly",
  host: "198.51.100.7",
  port: 8080,
  type: "http",
  countryCode: "ZZ",
  qualityScore: 50,
  latencyMs: 100,
  anonymity: null,
  lastValidated: null,
} as never);
const payload = {
  name: "[proxifly] 198.51.100.7:8080",
  type: "http",
  host: "198.51.100.7",
  port: 8080,
  source: "proxifly",
};

// both requests passed the route's "in pool" look before either promoted
const first = await promoteFreeProxyToPool(id, payload);
const second = await promoteFreeProxyToPool(id, payload);
check(
  "the first promote adds a pool entry",
  typeof first === "string" && registryRows("198.51.100.7") >= 1
);
check(
  "a second promote of the same proxy adds no second pool entry",
  registryRows("198.51.100.7") === 1,
  `${registryRows("198.51.100.7")} pool entries`
);
check(
  "and answers with the pool entry of the first",
  second === first,
  `first ${first}, second ${second}`
);
const stored = await getFreeProxyById(id);
check(
  "the free proxy still points at that entry",
  stored?.inPool === true && stored?.poolProxyId === first
);

// a proxy whose pool entry was deleted (the trigger clears in_pool) can be promoted again
db.prepare("DELETE FROM proxy_registry WHERE id = ?").run(first);
const cleared = await getFreeProxyById(id);
check(
  "deleting the pool entry clears the mark",
  cleared?.inPool === false && cleared?.poolProxyId === null
);
const again = await promoteFreeProxyToPool(id, payload);
check(
  "and it can be promoted again",
  typeof again === "string" && again !== first && registryRows("198.51.100.7") === 1
);
check(
  "an unknown id still answers null",
  (await promoteFreeProxyToPool("no-such-id", payload)) === null
);

process.exit(failed ? 1 : 0);
