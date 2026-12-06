// Re-adding a provider account that already exists (the same name, or the same value under
// another name) updates that account in place. The request path and the model list must see
// the new values at once, as they do after every other account write. Made-up values,
// in-process, no server, no network.
//
//   DATA_DIR=$(mktemp -d) npx tsx --tsconfig tsconfig.json tests/checks/check-w2-connection-readd.mts
import { createProviderConnection } from "../../src/lib/db/providers.ts";
import {
  getCachedRawProviderConnections,
  getCachedProviderConnectionById,
  getModelCatalogCacheVersion,
} from "../../src/lib/db/readCache.ts";

let failed = 0;
const check = (name: string, ok: boolean, detail = "") => {
  if (!ok) failed++;
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`);
};

type Row = { id?: string; name?: string; apiKey?: string };
const provider = "openai";
const filter = { provider, isActive: true };
const add = async (name: string, apiKey: string) =>
  (await createProviderConnection({
    provider,
    authType: "apikey",
    name,
    apiKey,
    isActive: true,
  })) as Row;

const created = await add("zz-account", "first-made-up-value");
const id = String(created.id);
const listed = async () => (await getCachedRawProviderConnections(filter)) as Row[];
const byId = async () => (await getCachedProviderConnectionById(id)) as Row | null;

// Fill both caches the way the request path does.
check("the new account is listed", (await listed()).length === 1);
check("and read by its id", (await byId())?.apiKey === "first-made-up-value");
const version = getModelCatalogCacheVersion();

const readded = await add("zz-account", "second-made-up-value");
check("re-adding under the same name updates that account", readded.id === id);
const rows = await listed();
check(
  "the account list of the request path has the new value at once",
  rows.length === 1 && rows[0]?.apiKey === "second-made-up-value",
  `${rows.length} rows, value ${rows[0]?.apiKey}`
);
const one = await byId();
check("so does the read by id", one?.apiKey === "second-made-up-value", `value ${one?.apiKey}`);
check(
  "and the model list is told that accounts changed",
  getModelCatalogCacheVersion() !== version
);

const renamed = await add("zz-renamed", "second-made-up-value");
check("re-adding the same value under another name updates that account", renamed.id === id);
const after = await listed();
check(
  "and the request path sees the new name at once",
  after.length === 1 && after[0]?.name === "zz-renamed",
  `${after.length} rows, name ${after[0]?.name}`
);

process.exit(failed ? 1 : 0);
