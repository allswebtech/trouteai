// The account status the combo builder shows (src/lib/combos/builderOptions.ts). The database
// keeps rateLimitedUntil as an ISO date text. Run from the repository root:
//   DATA_DIR=$(mktemp -d) npx tsx --tsconfig tsconfig.json tests/checks/check-w2-builder-status.mts
import { expandConnectionOptions } from "../../src/lib/combos/builderOptions.ts";

let n = 0;
let failed = 0;
function check(name: string, ok: boolean, detail = "") {
  n++;
  if (!ok) failed++;
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`);
}

const inMinutes = (m: number) => new Date(Date.now() + m * 60_000).toISOString();
const status = (conn: Record<string, unknown>) =>
  expandConnectionOptions([{ id: "alpha", provider: "kiro", ...conn }])[0]?.status;

check(
  "a limit until a later ISO time: rate-limited",
  status({ rateLimitedUntil: inMinutes(30), testStatus: "unavailable" }) === "rate-limited",
  String(status({ rateLimitedUntil: inMinutes(30), testStatus: "unavailable" }))
);
check(
  "a limit until a later epoch number: rate-limited (unchanged)",
  status({ rateLimitedUntil: Date.now() + 30 * 60_000 }) === "rate-limited"
);
check(
  "a limit that already passed: active",
  status({ rateLimitedUntil: inMinutes(-5), testStatus: "active" }) === "active",
  String(status({ rateLimitedUntil: inMinutes(-5), testStatus: "active" }))
);
check("no limit: active", status({ rateLimitedUntil: null }) === "active");
check("an unreadable limit text: active", status({ rateLimitedUntil: "soon" }) === "active");
check("switched off: inactive", status({ isActive: false, rateLimitedUntil: inMinutes(30) }) === "inactive");
check("a failed test: error", status({ testStatus: "failed" }) === "error");

// A keyless account row with several fingerprints: each one carries the same status.
{
  const options = expandConnectionOptions([
    {
      id: "shop",
      provider: "opencode",
      rateLimitedUntil: inMinutes(10) as unknown as number,
      providerSpecificData: { fingerprints: ["fp-a", "fp-b"] },
    },
  ]);
  check(
    "fingerprint accounts of a limited row: rate-limited",
    options.length === 2 && options.every((o) => o.status === "rate-limited"),
    options.map((o) => o.status).join(",")
  );
}

console.log(`${n - failed}/${n} passed`);
process.exit(failed > 0 ? 1 : 0);
