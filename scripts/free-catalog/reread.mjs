#!/usr/bin/env node
// Weekly re-read of the free catalog's sources. It fetches every provider page in
// config/quality/free-catalog-evidence.json once, looks for the sentences each entry expects, and
// writes a proposal: a report, the ledger it proposes and a line diff between the two. It never
// edits the catalog or the ledger; a person reads the pages it names and changes the catalog by hand
// (then `node scripts/free-catalog/evidence.mjs --write`).
//
//   node scripts/free-catalog/reread.mjs --out <folder> [--today YYYY-MM-DD]
//
// Exit code 0 when every page still holds what it expects, 1 when the report names a page to read.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { LEDGER_PATH, normalizePageText, pageHashOf, serializeLedger } from "./ledger.mjs";

const FETCH_TIMEOUT_MS = 30_000;
const MAX_PAGE_BYTES = 8 * 1024 * 1024;

/** The default page reader: plain https GET, redirects followed, no cookies, no keys. */
export async function fetchPage(url) {
  if (!url.startsWith("https://")) throw new Error("only https pages are read");
  const res = await fetch(url, {
    redirect: "follow",
    signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
    headers: { "user-agent": "Mozilla/5.0 (free-catalog re-read)", accept: "text/html,text/*,*/*" },
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const text = await res.text();
  if (text.length > MAX_PAGE_BYTES) throw new Error("page larger than 8 MB");
  return text;
}

/**
 * Re-reads every page once and returns the per-entry results and the proposed ledger.
 * `fetchPage(url)` resolves to the page text or throws; it is the only way out of the process.
 *
 * Results: `holds` (every expected sentence found, page as last read or never hashed),
 * `holds-page-changed` (sentences found, other text on the page changed), `changed` (a sentence is
 * gone), `unread` (nothing to expect yet: only the page hash is recorded), `unreachable` (not read:
 * a page with sentences to expect, or a page that is gone, 404 or 410), `blocked` (not read, and
 * nothing to expect yet: many sites refuse the shared addresses of hosted job runners, so such a
 * page is listed for the next person who reads it, like an `unread` one).
 */
export async function rereadLedger(ledger, { fetchPage: read = fetchPage, today }) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(today ?? "")) throw new Error("today must be YYYY-MM-DD");
  const pages = new Map();
  for (const url of new Set(ledger.sources.map((s) => s.url))) {
    try {
      pages.set(url, { ok: true, raw: await read(url) });
    } catch (error) {
      pages.set(url, { ok: false, error: String(error?.message ?? error) });
    }
  }
  const results = [];
  const proposedSources = [];
  for (const entry of ledger.sources) {
    const page = pages.get(entry.url);
    if (!page.ok) {
      const gone = /^HTTP (404|410)$/.test(page.error);
      results.push({
        url: entry.url,
        checkedAt: entry.checkedAt,
        rows: entry.rows,
        result: entry.expect.length === 0 && !gone ? "blocked" : "unreachable",
        detail: page.error,
      });
      proposedSources.push(entry);
      continue;
    }
    const text = normalizePageText(page.raw);
    const hash = pageHashOf(page.raw);
    const missing = entry.expect.filter((s) => !text.includes(normalizePageText(s)));
    let result;
    if (entry.expect.length === 0) result = "unread";
    else if (missing.length > 0) result = "changed";
    else if (entry.pageHash && entry.pageHash !== hash) result = "holds-page-changed";
    else result = "holds";
    results.push({
      url: entry.url,
      checkedAt: entry.checkedAt,
      rows: entry.rows,
      result,
      missing,
      pageHash: hash,
    });
    if (result === "holds" || result === "holds-page-changed") {
      proposedSources.push({ ...entry, checkedAt: today, pageHash: hash });
    } else {
      // A changed page keeps its old day: the rows wait for a person. An unread page gets its hash,
      // so the next run can tell whether it moved.
      proposedSources.push({ ...entry, pageHash: result === "unread" ? hash : entry.pageHash });
    }
  }
  return { results, proposed: { ...ledger, sources: proposedSources } };
}

/** A plain line diff (longest common subsequence), `-` for removed and `+` for added lines. */
export function lineDiff(before, after) {
  const a = before.split("\n");
  const b = after.split("\n");
  const lcs = Array.from({ length: a.length + 1 }, () => new Uint32Array(b.length + 1));
  for (let i = a.length - 1; i >= 0; i--)
    for (let j = b.length - 1; j >= 0; j--)
      lcs[i][j] = a[i] === b[j] ? lcs[i + 1][j + 1] + 1 : Math.max(lcs[i + 1][j], lcs[i][j + 1]);
  const out = [];
  let i = 0;
  let j = 0;
  while (i < a.length || j < b.length) {
    if (i < a.length && j < b.length && a[i] === b[j]) {
      i++;
      j++;
    } else if (j < b.length && (i === a.length || lcs[i][j + 1] > lcs[i + 1][j])) {
      out.push(`+${b[j++]}`);
    } else {
      out.push(`-${a[i++]}`);
    }
  }
  return out.join("\n");
}

const NEEDS_A_PERSON = new Set(["changed", "unreachable"]);

/** True when the report names a page a person must read now (the job shows red). */
export function needsAPerson(results) {
  return results.some((r) => NEEDS_A_PERSON.has(r.result));
}

export function renderReport(results, today) {
  const lines = [`# Free catalog re-read, ${today}`, ""];
  const count = (r) => results.filter((x) => x.result === r).length;
  lines.push(
    `holds ${count("holds")}, holds with other page text changed ${count("holds-page-changed")}, ` +
      `changed ${count("changed")}, unreachable ${count("unreachable")}, nothing to expect yet ${count("unread")}, ` +
      `not read and nothing to expect yet ${count("blocked")}`,
    "",
    "Nothing was edited. For a changed or unreachable page, read it and change the catalog rows by hand;",
    "then run node scripts/free-catalog/evidence.mjs --write.",
    ""
  );
  for (const r of results.filter((x) => x.result !== "holds")) {
    lines.push(`## ${r.result}: ${r.url}`, `read on ${r.checkedAt}; rows: ${r.rows.join(", ")}`);
    if (r.result === "unreachable" || r.result === "blocked") lines.push(`error: ${r.detail}`);
    for (const s of r.missing ?? []) lines.push(`no longer on the page: ${s}`);
    if (r.result === "holds-page-changed") {
      lines.push(`the expected sentences are still there; the proposal moves the day to ${today}`);
    }
    lines.push("");
  }
  return lines.join("\n");
}

async function main() {
  const args = process.argv.slice(2);
  const outIndex = args.indexOf("--out");
  const todayIndex = args.indexOf("--today");
  if (outIndex < 0 || !args[outIndex + 1]) {
    console.error(
      "usage: node scripts/free-catalog/reread.mjs --out <folder> [--today YYYY-MM-DD]"
    );
    process.exit(2);
  }
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
  const outDir = path.resolve(args[outIndex + 1]);
  if (
    outDir === root ||
    outDir.startsWith(path.join(root, "config")) ||
    outDir.startsWith(path.join(root, "open-sse"))
  ) {
    console.error("the proposal goes to a folder of its own, never into config/ or open-sse/");
    process.exit(2);
  }
  const today = todayIndex >= 0 ? args[todayIndex + 1] : new Date().toISOString().slice(0, 10);
  const current = fs.readFileSync(path.join(root, LEDGER_PATH), "utf8");
  const { results, proposed } = await rereadLedger(JSON.parse(current), { today });
  const proposedText = serializeLedger(proposed);
  fs.mkdirSync(outDir, { recursive: true });
  const report = renderReport(results, today);
  fs.writeFileSync(path.join(outDir, "free-catalog-reread.md"), report + "\n");
  fs.writeFileSync(path.join(outDir, "free-catalog-evidence.proposed.json"), proposedText);
  fs.writeFileSync(
    path.join(outDir, "free-catalog-evidence.diff"),
    lineDiff(current, proposedText) + "\n"
  );
  console.log(report);
  process.exit(needsAPerson(results) ? 1 : 0);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await main();
}
