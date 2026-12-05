// The first-start wizard (/dashboard/onboarding): every provider it offers is one the provider
// list accepts, so pressing "Add provider" can work for each of them. In-process, no server.
// Run from the repository root:
//   DATA_DIR=$(mktemp -d) npx tsx --tsconfig tsconfig.json tests/checks/check-g7-onboarding.mts
import fs from "node:fs";

const write = (line: string) => process.stdout.write(line + "\n");
for (const k of ["log", "info", "warn", "debug", "error"] as const) console[k] = () => {};
let failed = 0;
const check = (name: string, ok: boolean, detail = "") => {
  if (!ok) failed++;
  write(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`);
};

const { isManagedProviderConnectionId } = await import("../../src/lib/providers/catalog.ts");

const PAGE = "src/app/(dashboard)/dashboard/onboarding/page.tsx";
const source = fs.readFileSync(PAGE, "utf8");

// The wizard's own provider buttons, read from the page.
const block = source.slice(
  source.indexOf("const COMMON_PROVIDERS"),
  source.indexOf("];", source.indexOf("const COMMON_PROVIDERS"))
);
const offered = [...block.matchAll(/\{\s*id:\s*"([^"]+)",\s*name:\s*"([^"]+)"/g)].map((m) => ({
  id: m[1],
  name: m[2],
}));
check("the wizard offers providers", offered.length >= 4, String(offered.length));

// POST /api/providers refuses any id this gate rejects with 400 "Invalid provider"
// (src/app/api/providers/route.ts, the business check after the body is read).
for (const p of offered) {
  check(
    `"${p.name}" (${p.id}) is a provider the create route accepts`,
    isManagedProviderConnectionId(p.id)
  );
}

write(failed ? `${failed} failed` : "all passed");
process.exit(failed ? 1 : 0);
