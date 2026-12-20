// One public free-token figure: computed from the catalog rows that hold (a provider page read in the
// two weeks before the catalog date, no card, deposit or ID gate, terms that do not forbid the use),
// shown with its date, and the same in the summary API, the dashboard and the README. The old
// per-provider sum and the row-sum figure (ended offers included) are shown nowhere. In-process, no
// server, no network. Run from the repository root:
//   sh tests/checks/run.sh check-free-headline.mts
import fs from "node:fs";
import path from "node:path";

import * as catalog from "../../open-sse/config/freeModelCatalog.ts";
import * as tierCatalog from "../../open-sse/config/freeTierCatalog.ts";
import {
  FREE_CATALOG_CURATED_AT,
  FREE_MODEL_BUDGETS,
} from "../../open-sse/config/freeModelCatalog.data.ts";
import type { FreeModelBudget } from "../../open-sse/config/freeModelCatalog.ts";

const write = (line: string) => process.stdout.write(line + "\n");
for (const k of ["log", "info", "warn", "debug"] as const) console[k] = () => {};
let failed = 0;
const check = (name: string, ok: boolean, detail = "") => {
  if (!ok) failed++;
  write(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`);
};

const { computePublicFreeHeadline, formatPublicFreeHeadline, formatTokenHeadline } = catalog;
const h = computePublicFreeHeadline();
check("the headline carries the catalog date", h.asOf === FREE_CATALOG_CURATED_AT, h.asOf);
check("the headline is a positive figure", h.steadyRecurringTokens > 0);
check(
  "the headline sentence is built from the figure and the date",
  h.headline === formatPublicFreeHeadline(h) &&
    h.headline.includes(formatTokenHeadline(h.steadyRecurringTokens)) &&
    h.headline.includes(h.asOf),
  h.headline
);
check(
  "the sentence names the conditions next to the number",
  /no card/.test(h.headline) &&
    /one account each/.test(h.headline) &&
    /can change/.test(h.headline),
  h.headline
);

// Every counted row holds.
const DAY = 86_400_000;
const floor = new Date(Date.parse(`${h.asOf}T00:00:00Z`) - catalog.FREE_HEADLINE_MAX_AGE_DAYS * DAY)
  .toISOString()
  .slice(0, 10);
// Every row the figure was computed from holds: a source read within the window, terms that allow
// the use. (Gates are left to the counting rule, tested on made-up rows below.)
const notHolding = h.perModel
  .filter(
    (m) =>
      m.source === null ||
      m.checkedAt === null ||
      m.checkedAt < floor ||
      m.checkedAt > h.asOf ||
      m.tos === "avoid"
  )
  .map((m) => `${m.provider}/${m.modelId}`);
const counted = h.perModel.filter(
  (m) => m.monthlyTokens > 0 && !catalog.isCountingGated(m) && !catalog.isSocialGated(m)
);
check("the counted rows are listed", counted.length > 0, String(counted.length));
check("only rows that hold are counted", notHolding.length === 0, notHolding.join(", "));
check(
  "the providers behind the figure are listed",
  h.providers.length > 0 && h.providers.includes("groq") && h.providers.includes("cloudflare-ai"),
  h.providers.join(", ")
);

// The rule on made-up rows.
const row = (over: Partial<FreeModelBudget>): FreeModelBudget => ({
  provider: "p",
  modelId: "m",
  displayName: "m",
  monthlyTokens: 1_000_000,
  creditTokens: 0,
  freeType: "recurring-daily",
  poolKey: null,
  tos: "ok",
  source: "https://p.example/limits",
  checkedAt: "2026-12-20",
  ...over,
});
const sum = (entries: FreeModelBudget[]) =>
  computePublicFreeHeadline({ entries, asOf: "2026-12-20" }).steadyRecurringTokens;
check("a fresh row counts", sum([row({})]) === 1_000_000);
check("a row read 14 days before counts", sum([row({ checkedAt: "2026-12-06" })]) === 1_000_000);
check("a row read 15 days before does not", sum([row({ checkedAt: "2026-12-05" })]) === 0);
check("a row without a source does not", sum([row({ source: null, checkedAt: null })]) === 0);
check("a row whose terms forbid the use does not", sum([row({ tos: "avoid" })]) === 0);
check("a row behind a card does not", sum([row({ gates: ["card"] })]) === 0);
check(
  "a shared pool counts once",
  sum([row({ poolKey: "x" }), row({ modelId: "n", poolKey: "x" })]) === 1_000_000
);

// The other figures are gone.
check(
  "the per-provider sum is no longer built",
  !("computeFreeTierTotals" in tierCatalog) && !("FREE_TIER_BUDGETS" in tierCatalog)
);
function* files(dir: string): Generator<string> {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    if (e.name === "node_modules" || e.name.startsWith(".")) continue;
    const p = path.join(dir, e.name);
    if (e.isDirectory()) yield* files(p);
    else if (/\.(ts|tsx|mts|mjs|json)$/.test(e.name)) yield p;
  }
}
const oldWords = /documented free tokens|ended offers included|the way free-tier catalogs count/;
const stillThere = [...files("src"), ...files("open-sse")].filter((f) =>
  oldWords.test(fs.readFileSync(f, "utf8"))
);
check("no page or API builds the old figures", stillThere.length === 0, stillThere.join(", "));
const headlineView = fs.readFileSync(
  "src/app/(dashboard)/dashboard/free-tiers/FreeTierHeadline.tsx",
  "utf8"
);
check("the free-tiers headline shows no row-sum figure", !/rowSum|bigTokens/.test(headlineView));

// The summary API serves the same figure and date, and no row-sum.
const summary = await import("../../src/app/api/free-tier/summary/route.ts");
const res = await summary.GET(new Request("http://localhost/api/free-tier/summary"));
const body = await res.json();
check("the summary answers", res.status === 200, String(res.status));
check(
  "the summary headline is the public one",
  body.headline === h.headline && body.realTokens === h.steadyRecurringTokens,
  body.headline
);
check("the summary names the headline date", body.headlineAsOf === h.asOf, body.headlineAsOf);
check("the summary has no row-sum", !("rowSum" in body) && !("rowSumSource" in body));
check(
  "the summary lists no ended row",
  !body.perModel.some((m: { freeType: string }) => m.freeType === "discontinued")
);

// The README line is the computed one.
const readme = fs.readFileSync("README.md", "utf8");
const m = readme.match(/<!-- free-tokens:start -->([^\n]*?)<!-- free-tokens:end -->/);
const expected = catalog.freeTokensReadmeLine(h);
check("the README has the free-token line", m !== null);
check(
  "the README line is the computed figure with its date",
  m?.[1] === expected,
  `README: ${m?.[1]} | computed: ${expected}`
);
check(
  "no other line of the README gives a free-token figure",
  readme
    .replace(m?.[0] ?? "", "")
    .match(/\d+(\.\d+)?\s?[MB]\b[^\n]*free tokens|free tokens[^\n]*~\d/) === null
);
check("the catalog is not empty", FREE_MODEL_BUDGETS.length > 0);

process.exit(failed ? 1 : 0);
