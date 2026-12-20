#!/usr/bin/env node
// The README's free-token sentence, between `<!-- free-tokens:start -->` and `<!-- free-tokens:end -->`
// on one line,
// comes from the catalog (computePublicFreeHeadline) with its date, never by hand. Without arguments
// it exits 1 when the README differs; `--write` puts the computed line in.
//
//   node scripts/free-catalog/readme-line.mjs           check
//   node scripts/free-catalog/readme-line.mjs --write   rewrite the line
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import {
  computePublicFreeHeadline,
  freeTokensReadmeLine,
} from "../../open-sse/config/freeModelCatalog.ts";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const file = path.join(root, "README.md");
const readme = fs.readFileSync(file, "utf8");
const block = /<!-- free-tokens:start -->[^\n]*?<!-- free-tokens:end -->/;
if (!block.test(readme)) {
  console.error("README.md has no free-tokens block");
  process.exit(1);
}
const line = freeTokensReadmeLine(computePublicFreeHeadline());
const next = readme.replace(
  block,
  () => `<!-- free-tokens:start -->${line}<!-- free-tokens:end -->`
);
if (process.argv.includes("--write")) {
  fs.writeFileSync(file, next);
  console.log(line);
} else if (next !== readme) {
  console.error(
    "README.md free-token line is not the computed one; run: node scripts/free-catalog/readme-line.mjs --write"
  );
  process.exit(1);
} else {
  console.log("README.md free-token line matches the catalog");
}
