// Every row of the free catalog names the provider page that proves it and the day that page was
// read; a row nobody proved carries no tokens. Ended offers are not in the catalog. The evidence
// ledger (config/quality/free-catalog-evidence.json) lists exactly the catalog's sources, rows and
// days. In-process, no server, no network. Run from the repository root:
//   sh tests/checks/run.sh check-free-catalog-evidence.mts
import fs from "node:fs";

import {
  FREE_CATALOG_CURATED_AT,
  FREE_MODEL_BUDGETS,
} from "../../open-sse/config/freeModelCatalog.data.ts";
import { RETIRED_FREE_ROWS } from "../../open-sse/config/freeModelCatalog.retired.data.ts";
import {
  LEDGER_PATH,
  buildEvidenceLedger,
  serializeLedger,
} from "../../scripts/free-catalog/ledger.mjs";

const write = (line: string) => process.stdout.write(line + "\n");
let failed = 0;
const check = (name: string, ok: boolean, detail = "") => {
  if (!ok) failed++;
  write(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`);
};
const id = (m: { provider: string; modelId: string }) => `${m.provider}/${m.modelId}`;
const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;

const rows = FREE_MODEL_BUDGETS;
check("the catalog has rows", rows.length > 100, String(rows.length));

const ended = rows.filter((m) => m.freeType === "discontinued").map(id);
check("no ended row is in the catalog", ended.length === 0, ended.slice(0, 5).join(", "));

const halfProved = rows.filter((m) => (m.source === null) !== (m.checkedAt === null)).map(id);
check("source and checkedAt come together", halfProved.length === 0, halfProved.join(", "));

const badSource = rows
  .filter((m) => m.source !== null && !/^https:\/\/[^\s"]+$/.test(m.source))
  .map((m) => `${id(m)} ${m.source}`);
check("every source is an https address", badSource.length === 0, badSource.join(", "));

const badDate = rows
  .filter(
    (m) =>
      m.checkedAt !== null &&
      (!ISO_DATE.test(m.checkedAt) ||
        Number.isNaN(Date.parse(`${m.checkedAt}T00:00:00Z`)) ||
        m.checkedAt > FREE_CATALOG_CURATED_AT)
  )
  .map((m) => `${id(m)} ${m.checkedAt}`);
check(
  "every checkedAt is a real day no later than the catalog date",
  badDate.length === 0,
  badDate.join(", ")
);

const unprovedWithTokens = rows
  .filter((m) => m.source === null && (m.monthlyTokens > 0 || m.creditTokens > 0))
  .map(id);
check(
  "a row without a source carries no tokens",
  unprovedWithTokens.length === 0,
  unprovedWithTokens.join(", ")
);

const seen = new Set<string>();
const dup = rows.map(id).filter((k) => (seen.has(k) ? true : (seen.add(k), false)));
check("no provider/model pair is listed twice", dup.length === 0, dup.join(", "));

// A row that left the catalog has its ledger entry, and the ledger never lists a live row as ended
// without a revival date.
const live = new Set(rows.map(id));
const revivedWithout = RETIRED_FREE_ROWS.filter((r) => live.has(id(r)) && !r.revivedAt).map(id);
check(
  "a retired row that is live again names its revival",
  revivedWithout.length === 0,
  revivedWithout.join(", ")
);

// The rows the Free combo and the headline lean on were read against their pages for this catalog.
for (const provider of ["groq", "sambanova", "cloudflare-ai", "gemini", "openrouter", "ovhcloud"]) {
  const own = rows.filter((m) => m.provider === provider && m.monthlyTokens >= 0);
  const stale = own.filter((m) => m.checkedAt !== FREE_CATALOG_CURATED_AT).map(id);
  const allowedStale = stale.filter(
    (k) => k === "cloudflare-ai/@cf/mistral/mistral-7b-instruct-v0.2-lora"
  );
  check(
    `${provider}: rows were read on the catalog date`,
    own.length > 0 && stale.length === allowedStale.length,
    stale.join(", ")
  );
}

// The ledger on disk is the one built from the catalog.
const onDisk = fs.readFileSync(LEDGER_PATH, "utf8");
const ledger = JSON.parse(onDisk);
const rebuilt = serializeLedger(buildEvidenceLedger(rows, FREE_CATALOG_CURATED_AT, ledger));
check(
  "the evidence ledger matches the catalog",
  rebuilt === onDisk,
  "run node scripts/free-catalog/evidence.mjs --write"
);
check("the ledger carries the catalog date", ledger.catalogCuratedAt === FREE_CATALOG_CURATED_AT);
const ledgerRows = new Set<string>(ledger.sources.flatMap((s: { rows: string[] }) => s.rows));
const notInLedger = rows.filter((m) => m.source !== null && !ledgerRows.has(id(m))).map(id);
check("every proved row is in the ledger", notInLedger.length === 0, notInLedger.join(", "));
const notLive = [...ledgerRows].filter((k) => !live.has(k));
check("the ledger lists no row the catalog lacks", notLive.length === 0, notLive.join(", "));
const withoutExpect = ledger.sources
  .filter((s: { checkedAt: string }) => s.checkedAt === FREE_CATALOG_CURATED_AT)
  .filter((s: { expect: string[] }) => s.expect.length === 0)
  .map((s: { url: string }) => s.url);
check(
  "every page read on the catalog date names a sentence to expect",
  withoutExpect.length === 0,
  withoutExpect.join(", ")
);

// The builder keeps what a person curated and drops what the catalog no longer has.
const tiny = buildEvidenceLedger(
  [
    { provider: "a", modelId: "m2", source: "https://a.example/p", checkedAt: "2026-12-01" },
    { provider: "a", modelId: "m1", source: "https://a.example/p", checkedAt: "2026-12-01" },
    { provider: "b", modelId: "x", source: null, checkedAt: null },
  ],
  "2026-12-02",
  {
    sources: [
      { url: "https://a.example/p", checkedAt: "2026-12-01", expect: ["kept"], pageHash: "abc" },
      { url: "https://gone.example/", checkedAt: "2026-11-01", expect: ["x"], pageHash: null },
    ],
  }
);
check(
  "the builder groups rows by page and day and keeps curated sentences",
  JSON.stringify(tiny) ===
    JSON.stringify({
      catalogCuratedAt: "2026-12-02",
      sources: [
        {
          url: "https://a.example/p",
          checkedAt: "2026-12-01",
          rows: ["a/m1", "a/m2"],
          expect: ["kept"],
          pageHash: "abc",
        },
      ],
    }),
  JSON.stringify(tiny)
);

process.exit(failed ? 1 : 0);
