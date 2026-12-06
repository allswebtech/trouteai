// The retention clean-up removes compression run records older than their retention and keeps
// the recent ones. The records are stamped in milliseconds (Date.now()), so the cut-off must be
// in milliseconds too: a cut-off in seconds is smaller than every record and removes nothing.
// In-process, made-up data only.
//
//   DATA_DIR=$(mktemp -d) npx tsx --tsconfig tsconfig.json tests/checks/check-w2-cleanup-units.mts
import { getDbInstance } from "../../src/lib/db/core.ts";
import { insertCompressionRunTelemetryRow } from "../../src/lib/db/compressionRunTelemetry.ts";
import { cleanupCompressionRunTelemetry } from "../../src/lib/db/cleanup.ts";

let failed = 0;
const check = (name: string, ok: boolean, detail = "") => {
  if (!ok) failed++;
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`);
};

const DAY_MS = 86_400_000;
const db = getDbInstance();

const row = (requestId: string) => ({
  requestId,
  model: "example-model",
  provider: "shop",
  source: "check",
  tokensBefore: 100,
  tokensAfter: 60,
  ratio: 0.6,
});
insertCompressionRunTelemetryRow(row("old-run"));
insertCompressionRunTelemetryRow(row("new-run"));
db.prepare("UPDATE compression_run_telemetry SET timestamp = ? WHERE request_id = ?").run(
  Date.now() - 60 * DAY_MS,
  "old-run"
);

const result = await cleanupCompressionRunTelemetry();
const left = (
  db.prepare("SELECT request_id FROM compression_run_telemetry ORDER BY request_id").all() as Array<{
    request_id: string;
  }>
).map((r) => r.request_id);

check("a run record 60 days old is removed", !left.includes("old-run"), `left: ${left.join(",")}`);
check("a run record of today is kept", left.includes("new-run"), `left: ${left.join(",")}`);
check("the result counts one removed record", result.deleted === 1, `deleted ${result.deleted}`);
check("no error", result.errors === 0, `errors ${result.errors}`);

process.exit(failed ? 1 : 0);
