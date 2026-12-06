// Deleting several provider accounts at once leaves the remaining accounts of each provider
// numbered 1, 2, 3 ... as deleting them one by one does. Routing weighs the number, and the
// dashboard shows it. Made-up values, in-process, no server, no network.
//
//   DATA_DIR=$(mktemp -d) npx tsx --tsconfig tsconfig.json tests/checks/check-w2-bulk-delete-order.mts
import { getDbInstance } from "../../src/lib/db/core.ts";
import {
  createProviderConnection,
  deleteProviderConnection,
  deleteProviderConnections,
} from "../../src/lib/db/providers.ts";

let failed = 0;
const check = (name: string, ok: boolean, detail = "") => {
  if (!ok) failed++;
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`);
};

const db = getDbInstance() as unknown as {
  prepare: (sql: string) => { all: (...a: unknown[]) => Array<{ name: string; priority: number }> };
};
const add = async (provider: string, name: string) =>
  String(
    (
      (await createProviderConnection({
        provider,
        authType: "apikey",
        name,
        apiKey: `made-up-value-${provider}-${name}`,
        isActive: true,
      })) as { id?: string }
    ).id
  );
const order = (provider: string) =>
  db
    .prepare("SELECT name, priority FROM provider_connections WHERE provider = ? ORDER BY priority")
    .all(provider)
    .map((r) => `${r.name}=${r.priority}`)
    .join(" ");

// Control: one by one.
await add("groq", "x");
const y = await add("groq", "y");
await add("groq", "z");
await deleteProviderConnection(y);
check("deleting one account renumbers the rest", order("groq") === "x=1 z=2", order("groq"));

// Several at once, over two providers.
await add("openai", "a");
const b = await add("openai", "b");
const c = await add("openai", "c");
await add("openai", "d");
const first = await add("anthropic", "first");
await add("anthropic", "second");
check(
  "four new accounts are numbered 1 to 4",
  order("openai") === "a=1 b=2 c=3 d=4",
  order("openai")
);

const deleted = await deleteProviderConnections([b, c, first]);
check("the bulk delete removes the three accounts", deleted === 3, `${deleted}`);
check(
  "the remaining accounts of the first provider are numbered 1 and 2",
  order("openai") === "a=1 d=2",
  order("openai")
);
check(
  "and the one left of the second provider is number 1",
  order("anthropic") === "second=1",
  order("anthropic")
);

process.exit(failed ? 1 : 0);
