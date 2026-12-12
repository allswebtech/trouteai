// The migration runner on a fresh database and on the paths that go wrong: every table, index,
// trigger and column the migration files declare is there, a second run applies nothing, and a
// file that fails half way leaves nothing behind and is tried again. In-process, no server.
//
//   DATA_DIR=$(mktemp -d) npx tsx --tsconfig tsconfig.json tests/checks/check-w2-migrations.mts
import fs from "node:fs";
import path from "node:path";

import { getDbInstance } from "../../src/lib/db/core.ts";
import { runMigrations } from "../../src/lib/db/migrationRunner.ts";
import { PREFIX_DUPLICATE_INDEXES } from "../../src/lib/db/schemaColumns.ts";

let failed = 0;
const check = (name: string, ok: boolean, detail = "") => {
  if (!ok) failed++;
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`);
};

type Db = {
  prepare: (sql: string) => {
    all: (...a: unknown[]) => unknown[];
    get: (...a: unknown[]) => unknown;
  };
  exec: (sql: string) => void;
};
const db = getDbInstance() as unknown as Db;

const objects = (type: string) =>
  new Set(
    (
      db.prepare("SELECT name FROM sqlite_master WHERE type = ?").all(type) as Array<{
        name: string;
      }>
    ).map((r) => r.name.toLowerCase())
  );
const columnsOf = (table: string) =>
  new Set(
    (db.prepare(`PRAGMA table_info("${table}")`).all() as Array<{ name: string }>).map((r) =>
      r.name.toLowerCase()
    )
  );

// 1. what the files declare, in file order (a later DROP or RENAME takes an object away again)
const dir = path.resolve("src/lib/db/migrations");
const files = fs
  .readdirSync(dir)
  .filter((f) => /^\d+_.+\.sql$/.test(f))
  .sort();
const want = new Map<string, string>(); // "kind:name" -> file
for (const file of files) {
  const sql = fs
    .readFileSync(path.join(dir, file), "utf8")
    .replace(/--[^\n]*/g, "")
    .replace(/\/\*[\s\S]*?\*\//g, "");
  const re =
    /CREATE\s+(?:VIRTUAL\s+)?TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?["`]?(\w+)|CREATE\s+(?:UNIQUE\s+)?INDEX\s+(?:IF\s+NOT\s+EXISTS\s+)?["`]?(\w+)|CREATE\s+TRIGGER\s+(?:IF\s+NOT\s+EXISTS\s+)?["`]?(\w+)|ALTER\s+TABLE\s+["`]?(\w+)["`]?\s+ADD\s+(?:COLUMN\s+)?["`]?(\w+)|ALTER\s+TABLE\s+["`]?(\w+)["`]?\s+DROP\s+(?:COLUMN\s+)?["`]?(\w+)|ALTER\s+TABLE\s+["`]?(\w+)["`]?\s+RENAME\s+TO\s+["`]?(\w+)|DROP\s+(TABLE|INDEX|TRIGGER|VIEW)\s+(?:IF\s+EXISTS\s+)?["`]?(\w+)/gi;
  for (const m of sql.matchAll(re)) {
    if (m[1]) want.set(`table:${m[1].toLowerCase()}`, file);
    else if (m[2]) want.set(`index:${m[2].toLowerCase()}`, file);
    else if (m[3]) want.set(`trigger:${m[3].toLowerCase()}`, file);
    else if (m[4]) want.set(`column:${m[4].toLowerCase()}.${m[5].toLowerCase()}`, file);
    else if (m[6]) want.delete(`column:${m[6].toLowerCase()}.${m[7].toLowerCase()}`);
    else if (m[8]) {
      want.delete(`table:${m[8].toLowerCase()}`);
      want.set(`table:${m[9].toLowerCase()}`, file);
    } else if (m[10]) want.delete(`${m[10].toLowerCase()}:${m[11].toLowerCase()}`);
  }
}
// 025 renames the old call log table; the start copies its rows out and drops it (core.ts).
want.delete("table:call_logs_v1_legacy");
const have = { table: objects("table"), index: objects("index"), trigger: objects("trigger") };
// The start drops an old index that a wider one covers (schemaColumns.ts): it counts while the
// wider one is there.
const coveredBy = new Map<string, string>(PREFIX_DUPLICATE_INDEXES.map(([old, wide]) => [old, wide]));
const missing: string[] = [];
for (const [key, file] of want) {
  const [kind, name] = key.split(/:(.*)/s);
  let ok: boolean;
  if (kind === "column") {
    const [table, column] = name.split(".");
    ok = !have.table.has(table) || columnsOf(table).has(column);
  } else {
    ok =
      (have as Record<string, Set<string>>)[kind].has(name) ||
      (kind === "table" && objects("view").has(name)) ||
      (kind === "index" && have.index.has(coveredBy.get(name) ?? ""));
  }
  if (!ok) missing.push(`${key} (${file})`);
}
check(
  "a fresh database has every table, index, trigger and column the files declare",
  missing.length === 0,
  missing.length ? missing.join(", ") : `${want.size} objects`
);

const applied = db.prepare("SELECT COUNT(*) AS n FROM _trouteai_migrations").get() as { n: number };
check(
  "every migration file is recorded once",
  applied.n === files.length,
  `${applied.n} rows, ${files.length} files`
);
check("a second run applies nothing", runMigrations(db as never) === 0);

// 2. a namespaced extra directory, read at call time, holds the made-up migrations below
const extra = fs.mkdtempSync(path.join(process.env.DATA_DIR || ".", "extra-"));
process.env.TROUTEAI_EXTRA_MIGRATIONS_DIRS = `zz=${extra}`;
const write = (name: string, sql: string) => fs.writeFileSync(path.join(extra, name), sql);
const tracked = (version: string) =>
  Boolean(db.prepare("SELECT 1 FROM _trouteai_migrations WHERE version = ?").get(version));

write(
  "001_half_way.sql",
  "CREATE TABLE zz_half (id TEXT PRIMARY KEY);\nINSERT INTO zz_half (id) VALUES ('a');\nINSERT INTO zz_missing (id) VALUES ('b');\n"
);
let threw = false;
try {
  runMigrations(db as never);
} catch {
  threw = true;
}
check("a file that fails half way stops the start", threw);
check(
  "and leaves neither its table nor a record behind",
  !objects("table").has("zz_half") && !tracked("zz-001")
);
threw = false;
try {
  runMigrations(db as never);
} catch {
  threw = true;
}
check("the next start tries it again and stops again", threw && !tracked("zz-001"));
write(
  "001_half_way.sql",
  "CREATE TABLE zz_half (id TEXT PRIMARY KEY);\nINSERT INTO zz_half (id) VALUES ('a');\n"
);
check("once mended it applies once", runMigrations(db as never) === 1 && tracked("zz-001"));
check("and a run after that applies nothing", runMigrations(db as never) === 0);

delete process.env.TROUTEAI_EXTRA_MIGRATIONS_DIRS;

// 3. a 073 missing from the record is run again, not only recorded: its "already there" look
// must not be a column of 083 (memories.needs_reindex), which every current database has
db.exec("DROP INDEX IF EXISTS idx_uh_key_provider_model_ts");
db.exec("DELETE FROM _trouteai_migrations WHERE version = '073'");
runMigrations(db as never);
check(
  "a missing 073 is run again, not only recorded",
  tracked("073") && objects("index").has("idx_uh_key_provider_model_ts"),
  `recorded ${tracked("073")}, index ${objects("index").has("idx_uh_key_provider_model_ts")}`
);

process.exit(failed ? 1 : 0);
