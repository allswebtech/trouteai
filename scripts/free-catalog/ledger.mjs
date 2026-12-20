// The evidence ledger of the free catalog (config/quality/free-catalog-evidence.json): one entry per
// provider page and the day it was read, with the catalog rows that page proves. It is built from the
// catalog's own `source` and `checkedAt` fields, so the two cannot disagree; `expect` (sentences that
// must still be on the page) and `pageHash` (the page as last read) are kept from the ledger on disk.
// Pure: no file or network access here.
import { createHash } from "node:crypto";

export const LEDGER_PATH = "config/quality/free-catalog-evidence.json";

/** One key per (page, day): rows read on different days keep their own entry. */
const entryKey = (url, checkedAt) => `${url} ${checkedAt}`;

/**
 * @param {Array<{provider: string, modelId: string, source: string|null, checkedAt: string|null}>} rows
 * @param {string} catalogCuratedAt
 * @param {{sources?: Array<{url: string, checkedAt: string, expect?: string[], pageHash?: string|null}>}} [previous]
 */
export function buildEvidenceLedger(rows, catalogCuratedAt, previous = {}) {
  const kept = new Map((previous.sources ?? []).map((s) => [entryKey(s.url, s.checkedAt), s]));
  const byKey = new Map();
  for (const row of rows) {
    if (row.source === null || row.checkedAt === null) continue;
    const key = entryKey(row.source, row.checkedAt);
    let entry = byKey.get(key);
    if (!entry) {
      const old = kept.get(key);
      entry = {
        url: row.source,
        checkedAt: row.checkedAt,
        rows: [],
        expect: old?.expect ?? [],
        pageHash: old?.pageHash ?? null,
      };
      byKey.set(key, entry);
    }
    entry.rows.push(`${row.provider}/${row.modelId}`);
  }
  const sources = [...byKey.values()]
    .map((e) => ({ ...e, rows: [...new Set(e.rows)].sort() }))
    .sort((a, b) => a.url.localeCompare(b.url) || a.checkedAt.localeCompare(b.checkedAt));
  return { catalogCuratedAt, sources };
}

/** The ledger as it is written to disk: two-space JSON and a final newline. */
export function serializeLedger(ledger) {
  return JSON.stringify(ledger, null, 2) + "\n";
}

const ENTITIES = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " ", "#39": "'" };

/**
 * A page reduced to its words for a substring test (the result is never shown as HTML): scripts,
 * styles and tags out, entities decoded, markdown table and emphasis marks turned into spaces, white
 * space collapsed (none before punctuation), lower case. Both the page and the expected sentences
 * go through it, so a moved line break, a bold label or a table border changes nothing.
 */
export function normalizePageText(raw) {
  return String(raw)
    .replace(/<script\b[\s\S]*?<\/script\b[^>]*>|<style\b[\s\S]*?<\/style\b[^>]*>/gi, " ")
    .replace(/<[^>]+>/g, " ")
    .replace(/&(#\d+|#x[0-9a-f]+|[a-z]+\d*);/gi, (m, name) => {
      const lower = name.toLowerCase();
      if (lower.startsWith("#x")) return String.fromCodePoint(parseInt(lower.slice(2), 16));
      if (lower.startsWith("#")) return String.fromCodePoint(Number(lower.slice(1)));
      return ENTITIES[lower] ?? m;
    })
    .replace(/[|*`_\\]/g, " ")
    .replace(/[“”]/g, '"')
    .replace(/[‘’]/g, "'")
    .replace(/\s+/g, " ")
    .replace(/ ([:;,.!?])/g, "$1")
    .trim()
    .toLowerCase();
}

export function pageHashOf(raw) {
  return createHash("sha256").update(normalizePageText(raw)).digest("hex").slice(0, 16);
}
