// API keys, the Custom Rate Limits list of a key: the editor starts from a copy of the key's own
// rateLimits (the objects of the loaded key). Typing a new number must change only the editor's
// copy. If an input writes into the row object in place, it changes the loaded key too, so
// leaving without saving does not undo it: the next open of that key shows the unsaved number
// and the next Save sends it. Two editors hold the list: the key's access page and the template
// policy editor. In-process, no server: the check reads the page sources.
//
//   DATA_DIR=$(mktemp -d) npx tsx --tsconfig tsconfig.json tests/checks/check-w2-rate-limit-cancel.mts
import fs from "node:fs";

let failed = 0;
const check = (name: string, ok: boolean, detail = "") => {
  if (!ok) failed++;
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`);
};
const dir = "src/app/(dashboard)/dashboard/api-manager";
const accessForm = fs.readFileSync(`${dir}/[id]/access/useApiKeyAccessForm.ts`, "utf8");
const policyTab = fs.readFileSync(`${dir}/components/KeyPolicyLimitsTab.tsx`, "utf8");
const policyUtils = fs.readFileSync(`${dir}/keyTemplatePolicyUtils.ts`, "utf8");

// The key's access page.
check(
  "the access page starts from a copy of the key's own rateLimits list",
  /rateLimits: \[\.\.\.arrayOrEmpty\(apiKey\?\.rateLimits\)\]/.test(accessForm)
);
const update = accessForm.slice(
  accessForm.indexOf("const updateRateLimit = useCallback("),
  accessForm.indexOf("[setFormState]", accessForm.indexOf("const updateRateLimit = useCallback("))
);
check("the access page has the row updater", update.length > 0);
check(
  "the row updater copies the list before it changes it",
  /const next = \[\.\.\.prev\.rateLimits\];/.test(update)
);
check(
  "the row updater gives the row a new object",
  /next\[index\] = \{ limit, window: windowVal \};/.test(update)
);
check(
  "the row updater does not write into the loaded row",
  !/next\[index\]\.(limit|window)\s*=/.test(update)
);

// The template policy editor.
check(
  "the policy editor reads a copy of every row",
  /rateLimits: Array\.isArray\(key\.rateLimits\) \? key\.rateLimits\.map\(\(r\) => \(\{ \.\.\.r \}\)\) : \[\]/.test(
    policyUtils
  )
);
const bodies = [...policyTab.matchAll(/updateState\(\(p\) => \{([\s\S]*?)\}\);/g)].map((m) => m[1]);
const rowBodies = bodies.filter(
  (body) => /next\[idx\]/.test(body) && /p\.rateLimits/.test(body)
);
check(
  "the policy editor has the two row updaters",
  rowBodies.length === 2,
  `found ${rowBodies.length}`
);
for (const [i, field] of (["limit", "window"] as const).entries()) {
  const body = rowBodies[i] ?? "";
  check(
    `the ${field} input copies the list before it changes it`,
    /const next = \[\.\.\.p\.rateLimits\];/.test(body)
  );
  const inPlace = new RegExp(`next\\[idx\\]\\.${field}\\s*=`).test(body);
  check(
    `the ${field} input does not write into the loaded row`,
    !inPlace,
    inPlace ? `the updater writes next[idx].${field} in place` : ""
  );
  check(
    `the ${field} input gives the row a new object that keeps the other field`,
    new RegExp(`next\\[idx\\] = \\{ \\.\\.\\.next\\[idx\\], ${field}: val \\};`).test(body)
  );
}

process.exit(failed ? 1 : 0);
