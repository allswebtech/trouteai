// A retired provider is shown as retired. The provider card strikes its name through and shows
// the reason only when `deprecated` is set (ProviderCard.tsx), and the onboarding wizard lists it
// after the live ones. The catalog marked MonsterAPI with `isDeprecated`, a key nothing reads, so
// it was offered as a live provider and its retirement reason was never shown. In-process.
//
//   DATA_DIR=$(mktemp -d) npx tsx --tsconfig tsconfig.json tests/checks/check-w2-retired-provider.mts
import { AI_PROVIDERS } from "../../src/shared/constants/providers.ts";
import { getWizardApiKeyProviderOptions } from "../../src/app/(dashboard)/dashboard/providers/components/onboarding/providerOnboardingCatalog.ts";

// Set after the imports: an import can replace the global fetch. Nothing here may go out.
const fetched: string[] = [];
globalThis.fetch = (async (input: RequestInfo | URL) => {
  fetched.push(String(input instanceof Request ? input.url : input));
  throw new Error("no network in this check");
}) as typeof fetch;

let failed = 0;
const check = (name: string, ok: boolean, detail = "") => {
  if (!ok) failed++;
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`);
};

const entries = Object.values(AI_PROVIDERS) as Array<Record<string, unknown>>;
check("the catalog has entries", entries.length > 100, String(entries.length));

const reasonWithoutFlag = entries
  .filter((p) => typeof p.deprecationReason === "string" && p.deprecated !== true)
  .map((p) => String(p.id));
check(
  "every provider with a retirement reason is marked retired",
  reasonWithoutFlag.length === 0,
  reasonWithoutFlag.join(", ")
);

const unreadKey = entries.filter((p) => "isDeprecated" in p).map((p) => String(p.id));
check("no provider uses a retirement key nothing reads", unreadKey.length === 0, unreadKey.join(", "));

for (const id of ["monsterapi", "galadriel", "predibase"]) {
  check(`${id} is marked retired`, AI_PROVIDERS[id]?.deprecated === true, String(AI_PROVIDERS[id]?.deprecated));
}

const options = getWizardApiKeyProviderOptions();
const monster = options.find((o) => o.id === "monsterapi");
check("the wizard offers monsterapi as retired", monster?.deprecated === true, String(monster?.deprecated));
const live = options.find((o) => o.id === "together");
check("a live provider stays live in the wizard", live?.deprecated === false, String(live?.deprecated));

check("no request left the process", fetched.length === 0, fetched.join(", "));
process.exit(failed ? 1 : 0);
