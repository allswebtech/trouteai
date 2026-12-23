// Check the Home defaults: the provider map switch and the security banner's path. In-process,
// no server:
//   DATA_DIR=$(mktemp -d) npx tsx --tsconfig tsconfig.json tests/checks/check-home-connect.mts
import fs from "node:fs";
import { shouldShowProviderTopologyOnHome } from "../../src/app/(dashboard)/dashboard/homeAppearance.ts";

let failed = 0;
function check(name: string, ok: boolean, detail = "") {
  if (!ok) failed++;
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`);
}

check(
  "the provider map shows unless switched off",
  shouldShowProviderTopologyOnHome(undefined) === true
);
check(
  "the provider map hides when switched off",
  shouldShowProviderTopologyOnHome(false) === false
);
check("the provider map shows when switched on", shouldShowProviderTopologyOnHome(true) === true);

const page = fs.readFileSync("src/app/(dashboard)/home/page.tsx", "utf8");
const banner = fs.readFileSync("src/app/(dashboard)/dashboard/BootstrapBanner.tsx", "utf8");
check(
  "the security banner gets the real path of the secrets file",
  /path\.join\(resolveDataDir\(\), "server\.env"\)/.test(page) &&
    /<BootstrapBanner envFilePath=\{envFilePath\} \/>/.test(page)
);
check(
  "the banner shows that path before any guess",
  /const dataDir =\s*envFilePath \|\|/.test(banner)
);
check(
  "the all-set card is gone",
  !fs.existsSync("src/app/(dashboard)/dashboard/home-start/GetStartedCard.tsx")
);

process.exit(failed ? 1 : 0);
