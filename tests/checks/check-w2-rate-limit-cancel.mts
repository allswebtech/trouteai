// API keys page, permissions of a key: the Custom Rate Limits list starts from the key's own
// rateLimits (the objects of the loaded key list). Typing a new number must change only the
// modal's copy. If the input writes into the row object in place, it changes the loaded key
// too, so Cancel does not undo it: the next open of that key shows the unsaved number and the
// next Save sends it. In-process, no server: the check reads the page source.
//
//   DATA_DIR=$(mktemp -d) npx tsx --tsconfig tsconfig.json tests/checks/check-w2-rate-limit-cancel.mts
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

check(
  "the modal starts from the key's own rateLimits list",
  /useState<Array<\{ limit: number; window: number \}>>\(\s*Array\.isArray\(apiKey\?\.rateLimits\) \? apiKey\.rateLimits : \[\]\s*\)/.test(
    page
  )
);

// The two number inputs (requests, seconds) each update one row with a block updater.
const bodies = [...page.matchAll(/setRateLimits\(\(prev\) => \{([\s\S]*?)\}\);/g)].map((m) => m[1]);
check("the page has the two row updaters", bodies.length === 2, `found ${bodies.length}`);

for (const [i, field] of (["limit", "window"] as const).entries()) {
  const body = bodies[i] ?? "";
  check(`the ${field} input copies the list before it changes it`, /const next = \[\.\.\.prev\];/.test(body));
  const inPlace = new RegExp(`next\\[index\\]\\.${field}\\s*=`).test(body);
  check(
    `the ${field} input does not write into the loaded row, so Cancel undoes it`,
    !inPlace,
    inPlace ? `the updater writes next[index].${field} in place` : ""
  );
  check(
    `the ${field} input gives the row a new object that keeps the other field`,
    new RegExp(`next\\[index\\] = \\{ \\.\\.\\.next\\[index\\], ${field}: val \\};`).test(body)
  );
}

process.exit(failed ? 1 : 0);
