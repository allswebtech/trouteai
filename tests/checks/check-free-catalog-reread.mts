// The weekly re-read of the free catalog's sources (scripts/free-catalog/reread.mjs), offline, on
// saved pages in tests/checks/free-catalog-pages/: a page that still says what the catalog expects
// is proposed with the new day, a page whose sentence is gone is reported and keeps its old day, an
// unreachable page is reported, a page that refuses the job but has nothing to expect yet is listed
// without turning the job red, and nothing in the repository is written. Run from the repository
// root:
//   sh tests/checks/run.sh check-free-catalog-reread.mts
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { normalizePageText, pageHashOf } from "../../scripts/free-catalog/ledger.mjs";
import {
  lineDiff,
  needsAPerson,
  renderReport,
  rereadLedger,
} from "../../scripts/free-catalog/reread.mjs";

const write = (line: string) => process.stdout.write(line + "\n");
let failed = 0;
const check = (name: string, ok: boolean, detail = "") => {
  if (!ok) failed++;
  write(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`);
};

const pages = path.join("tests", "checks", "free-catalog-pages");
const saved = (name: string) => fs.readFileSync(path.join(pages, name), "utf8");
const GROQ = "https://console.groq.com/docs/rate-limits.md";
const OVH = "https://help.ovhcloud.com/ovh-capabilities";
const GONE = "https://gone.example/pricing";
const NEW = "https://new.example/free";
const BLOCKED = "https://blocked.example/pricing";
const ENDED = "https://ended.example/models";

const ledger = {
  catalogCuratedAt: "2026-12-20",
  sources: [
    {
      url: GROQ,
      checkedAt: "2026-12-20",
      rows: ["groq/openai/gpt-oss-120b"],
      expect: ["| openai/gpt-oss-120b | 10 | 100 | 8K | 200K |"],
      pageHash: null,
    },
    {
      url: OVH,
      checkedAt: "2026-12-01",
      rows: ["ovhcloud/gpt-oss-120b"],
      expect: ["Anonymous : 2 requests per minute, per IP and per model."],
      pageHash: "0000000000000000",
    },
    { url: GONE, checkedAt: "2026-11-27", rows: ["x/y"], expect: ["50 requests"], pageHash: null },
    { url: NEW, checkedAt: "2026-11-27", rows: ["n/m"], expect: [], pageHash: null },
    { url: BLOCKED, checkedAt: "2026-11-27", rows: ["b/c"], expect: [], pageHash: null },
    { url: ENDED, checkedAt: "2026-11-27", rows: ["e/f"], expect: [], pageHash: null },
  ],
};

function reader(groqFile: string) {
  const asked: string[] = [];
  const read = async (url: string) => {
    asked.push(url);
    if (url === GROQ) return saved(groqFile);
    if (url === OVH) return saved("ovh-capabilities.html");
    if (url === NEW) return "<p>Free models: 100 requests a day.</p>";
    if (url === BLOCKED) throw new Error("HTTP 403");
    throw new Error("HTTP 404");
  };
  return { read, asked };
}

const TODAY = "2026-12-27";
const sameRun = reader("groq-rate-limits.md");
const first = await rereadLedger(ledger, { fetchPage: sameRun.read, today: TODAY });
const byUrl = (r: { results: Array<{ url: string; result: string }> }, url: string) =>
  r.results.find((x) => x.url === url);

check("each page is read once", sameRun.asked.length === 6, sameRun.asked.join(", "));
check("a page with its sentence holds", byUrl(first, GROQ)?.result === "holds");
check(
  "a sentence matches across tags, entities and line breaks",
  byUrl(first, OVH)?.result === "holds-page-changed",
  byUrl(first, OVH)?.result
);
check("a page that does not answer is unreachable", byUrl(first, GONE)?.result === "unreachable");
check("a page with nothing to expect is unread", byUrl(first, NEW)?.result === "unread");
check(
  "a page that refuses the job and has nothing to expect yet is blocked",
  byUrl(first, BLOCKED)?.result === "blocked",
  byUrl(first, BLOCKED)?.result
);
check(
  "a page with nothing to expect that is gone (404) is unreachable",
  byUrl(first, ENDED)?.result === "unreachable",
  byUrl(first, ENDED)?.result
);
const onlyBlocked = first.results.filter((r) => r.url !== GONE && r.url !== ENDED);
check(
  "blocked pages alone do not turn the job red; a gone page or a missing sentence does",
  !needsAPerson(onlyBlocked) &&
    needsAPerson(first.results.filter((r) => r.url === ENDED)) &&
    needsAPerson(first.results.filter((r) => r.url === GONE))
);
const firstReport = renderReport(first.results, TODAY);
check(
  "the report counts and lists a blocked page with its error",
  firstReport.includes("not read and nothing to expect yet 1") &&
    firstReport.includes(`## blocked: ${BLOCKED}`) &&
    firstReport.includes("error: HTTP 403"),
  firstReport.slice(0, 240)
);
check(
  "a blocked page is proposed as it was",
  JSON.stringify(first.proposed.sources.find((s) => s.url === BLOCKED)) ===
    JSON.stringify(ledger.sources.find((s) => s.url === BLOCKED))
);

const proposedGroq = first.proposed.sources.find((s) => s.url === GROQ);
check(
  "a page that holds is proposed with the new day and its hash",
  proposedGroq?.checkedAt === TODAY &&
    proposedGroq?.pageHash === pageHashOf(saved("groq-rate-limits.md"))
);
const proposedGone = first.proposed.sources.find((s) => s.url === GONE);
check("an unreachable page keeps its day", proposedGone?.checkedAt === "2026-11-27");
const proposedNew = first.proposed.sources.find((s) => s.url === NEW);
check(
  "an unread page keeps its day and gets a hash",
  proposedNew?.checkedAt === "2026-11-27" && typeof proposedNew?.pageHash === "string"
);

// The provider changed its table: the sentence is gone, the row waits for a person.
const changedRun = reader("groq-rate-limits-changed.md");
const second = await rereadLedger(ledger, { fetchPage: changedRun.read, today: TODAY });
const groqChanged = second.results.find((x) => x.url === GROQ);
check("a page whose sentence is gone is changed", groqChanged?.result === "changed");
check(
  "the report names the missing sentence",
  (groqChanged?.missing ?? []).includes("| openai/gpt-oss-120b | 10 | 100 | 8K | 200K |")
);
check(
  "a changed page keeps its old day",
  second.proposed.sources.find((s) => s.url === GROQ)?.checkedAt === "2026-12-20"
);
const report = renderReport(second.results, TODAY);
check(
  "the report lists the changed page with its rows",
  report.includes(`## changed: ${GROQ}`) && report.includes("groq/openai/gpt-oss-120b"),
  report.slice(0, 200)
);
check("the report says nothing was edited", report.includes("Nothing was edited."));

// The diff shows the moved day and nothing else for an otherwise equal ledger.
const diff = lineDiff(
  '{\n  "checkedAt": "2026-12-20",\n  "x": 1\n}',
  '{\n  "checkedAt": "2026-12-27",\n  "x": 1\n}'
);
check(
  "the line diff names the removed and the added line",
  diff === '-  "checkedAt": "2026-12-20",\n+  "checkedAt": "2026-12-27",',
  JSON.stringify(diff)
);

check(
  "normalizing keeps words and drops markup",
  normalizePageText("<b>All&nbsp;limits</b> reset | daily at <i>00:00</i>\n UTC") ===
    "all limits reset daily at 00:00 utc"
);
check(
  "a space a tag leaves before a colon does not matter",
  normalizePageText("<strong>Free Tier</strong> : Applied") ===
    normalizePageText("Free Tier: Applied")
);
check(
  "a non-date today is refused",
  await rereadLedger(ledger, { fetchPage: sameRun.read, today: "soon" }).then(
    () => false,
    () => true
  )
);

// The command itself, offline: it writes its three files to the folder it is given and touches
// nothing in the repository. Its pages fail here (no network), so it exits 1 with unreachable pages.
const watched = [
  "config/quality/free-catalog-evidence.json",
  "open-sse/config/freeModelCatalog.data.ts",
];
const hashes = () =>
  watched.map((f) => createHash("sha256").update(fs.readFileSync(f)).digest("hex")).join(",");
const before = hashes();
const out = fs.mkdtempSync(path.join(os.tmpdir(), "free-reread-"));
let code = 0;
try {
  execFileSync(
    process.execPath,
    [...process.execArgv, "scripts/free-catalog/reread.mjs", "--out", out, "--today", TODAY],
    { stdio: "pipe", env: { ...process.env } }
  );
} catch (error) {
  code = (error as { status?: number }).status ?? -1;
}
const written = fs.readdirSync(out).sort();
check(
  "the command writes the report, the proposed ledger and the diff",
  written.join(",") ===
    "free-catalog-evidence.diff,free-catalog-evidence.proposed.json,free-catalog-reread.md",
  written.join(",")
);
check("the command exits 1 when a page needs a person", code === 1, String(code));
check("the command changes nothing in the repository", hashes() === before);
let refused = false;
try {
  execFileSync(
    process.execPath,
    [...process.execArgv, "scripts/free-catalog/reread.mjs", "--out", "config/quality"],
    {
      stdio: "pipe",
    }
  );
} catch (error) {
  refused = (error as { status?: number }).status === 2;
}
check("the command refuses to write into config/", refused);
fs.rmSync(out, { recursive: true, force: true });

process.exit(failed ? 1 : 0);
