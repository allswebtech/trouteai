#!/usr/bin/env node
// Builds config/quality/free-catalog-evidence.json from the free catalog's `source` and `checkedAt`
// fields. Without arguments it only compares and exits 1 when the file on disk is out of date;
// `--write` rewrites it (sentences to expect and page hashes already in the file are kept).
//
//   node scripts/free-catalog/evidence.mjs           check
//   node scripts/free-catalog/evidence.mjs --write   rewrite the ledger
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import {
  FREE_CATALOG_CURATED_AT,
  FREE_MODEL_BUDGETS,
} from "../../open-sse/config/freeModelCatalog.data.ts";
import { LEDGER_PATH, buildEvidenceLedger, serializeLedger } from "./ledger.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const file = path.join(root, LEDGER_PATH);
const onDisk = fs.existsSync(file) ? fs.readFileSync(file, "utf8") : "";
const previous = onDisk ? JSON.parse(onDisk) : {};
const next = serializeLedger(
  buildEvidenceLedger(FREE_MODEL_BUDGETS, FREE_CATALOG_CURATED_AT, previous)
);

if (process.argv.includes("--write")) {
  fs.writeFileSync(file, next);
  console.log(`wrote ${LEDGER_PATH}`);
} else if (next !== onDisk) {
  console.error(
    `${LEDGER_PATH} does not match the catalog; run: node scripts/free-catalog/evidence.mjs --write`
  );
  process.exit(1);
} else {
  console.log(`${LEDGER_PATH} matches the catalog`);
}
