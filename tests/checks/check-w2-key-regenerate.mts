// API keys page: the show button keeps a revealed key in a cache so a second show needs no new
// request. Regenerate makes the old value dead at once, so the cache must not keep it: the row
// would show (and let a person select) a key that the gateway refuses. In-process, no server:
// the check reads the page source.
//
//   DATA_DIR=$(mktemp -d) npx tsx --tsconfig tsconfig.json tests/checks/check-w2-key-regenerate.mts
import fs from "node:fs";

let failed = 0;
const check = (name: string, ok: boolean, detail = "") => {
  if (!ok) failed++;
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`);
};

const page = fs.readFileSync(
  "src/app/(dashboard)/dashboard/api-manager/ApiManagerPageClient.tsx",
  "utf8"
);
const body = (start: string, end: string) => {
  const from = page.indexOf(start);
  const to = page.indexOf(end, from + start.length);
  return from >= 0 && to > from ? page.slice(from, to) : "";
};

const toggle = body("const handleToggleKeyVisibility = async", "\n  if (loading) {");
const regenerate = body("const handleRegenerateKey = async", "const handleCopyExistingKey");
const okBranch = regenerate.slice(
  regenerate.indexOf("if (res.ok)"),
  regenerate.indexOf("} else {")
);

check("the page has the show and regenerate handlers", toggle !== "" && regenerate !== "");
check(
  "the show button reuses a cached reveal (no new request when the cache has the key)",
  /!revealedKeys\.has\(keyId\)/.test(toggle)
);
check(
  "a regenerate that succeeds updates the cached reveal of that key",
  /setRevealedKeys\(/.test(okBranch),
  "without it the row shows the old, dead key on the next show"
);
check(
  "the cache then holds the new key, or nothing",
  /next\.set\(id, data\.key\)/.test(okBranch) && /next\.delete\(id\)/.test(okBranch)
);
check(
  "a key never shown before stays out of the cache",
  /if \(!prev\.has\(id\)\) return prev;/.test(okBranch)
);
check(
  "copy still asks the server for the key each time",
  /\/reveal`\);/.test(
    body("const handleCopyExistingKey = async", "const handleToggleKeyVisibility")
  )
);

process.exit(failed ? 1 : 0);
