// Re-adding an existing provider account with a priority (the add form sends 1 when none is
// chosen) keeps the accounts of that provider numbered 1, 2, 3 ... with no number twice, as
// adding a new account at that priority does. Made-up values, in-process, no server, no network.
//
//   DATA_DIR=$(mktemp -d) npx tsx --tsconfig tsconfig.json tests/checks/check-w2-readd-priority.mts
import { getDbInstance } from "../../src/lib/db/core.ts";
import { createProviderConnection } from "../../src/lib/db/providers.ts";

let failed = 0;
const check = (name: string, ok: boolean, detail = "") => {
  if (!ok) failed++;
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`);
};

const db = getDbInstance() as unknown as {
  prepare: (sql: string) => { all: (...a: unknown[]) => Array<{ name: string; priority: number }> };
};
const add = async (provider: string, name: string, priority?: number) =>
  createProviderConnection({
    provider,
    authType: "apikey",
    name,
    apiKey: `made-up-value-${provider}-${name}`,
    isActive: true,
    ...(priority === undefined ? {} : { priority }),
  });
const order = (provider: string) =>
  db
    .prepare(
      "SELECT name, priority FROM provider_connections WHERE provider = ? ORDER BY priority, name"
    )
    .all(provider)
    .map((r) => `${r.name}=${r.priority}`)
    .join(" ");

// Control: a new account added at priority 1 goes first and the others move down.
await add("groq", "x");
await add("groq", "y");
await add("groq", "z", 1);
check("a new account at priority 1 goes first", order("groq") === "z=1 x=2 y=3", order("groq"));

await add("openai", "a");
await add("openai", "b");
await add("openai", "c");
check("three accounts are numbered 1 to 3", order("openai") === "a=1 b=2 c=3", order("openai"));

await add("openai", "c", 1);
check(
  "re-adding the third account at priority 1 puts it first and moves the others down",
  order("openai") === "c=1 a=2 b=3",
  order("openai")
);

process.exit(failed ? 1 : 0);
