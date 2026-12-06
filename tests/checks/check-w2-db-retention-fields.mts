// The database settings save keeps the three retention periods the cleanup reads (domain cost
// history, compression cache stats, compression run telemetry). The save schema did not name
// them, so a value sent for them was dropped without a word and the cleanup kept its default.
// A save without them (the older shape) passes as before.
//   DATA_DIR=$(mktemp -d) npx tsx --tsconfig tsconfig.json tests/checks/check-w2-db-retention-fields.mts
import { databaseSettingsSchema } from "../../src/shared/validation/settingsSchemas.ts";
import {
  getUserDatabaseSettings,
  updateDatabaseSettings,
} from "../../src/lib/db/databaseSettings.ts";

const write = (line: string) => process.stdout.write(line + "\n");
for (const k of ["log", "info", "warn", "debug", "error"] as const) console[k] = () => {};
let failed = 0;
const check = (name: string, ok: boolean, detail = "") => {
  if (!ok) failed++;
  write(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`);
};

// the schema the PATCH route builds (src/app/api/settings/database/route.ts)
const patchSchema = databaseSettingsSchema.partial().strict();

const OLD_RETENTION = {
  quotaSnapshots: 7,
  compressionAnalytics: 30,
  mcpAudit: 30,
  a2aEvents: 30,
  callLogs: 30,
  usageHistory: 30,
  memoryEntries: 30,
  xpAuditLog: 30,
  autoCleanupEnabled: true,
};
const NEW_FIELDS = {
  domainCostHistory: 90,
  compressionCacheStats: 14,
  compressionRunTelemetry: 60,
};

const parsed = patchSchema.safeParse({ retention: { ...OLD_RETENTION, ...NEW_FIELDS } });
const kept = parsed.success ? (parsed.data.retention as Record<string, unknown>) : {};
check(
  "the save schema keeps the three retention periods",
  parsed.success &&
    kept.domainCostHistory === 90 &&
    kept.compressionCacheStats === 14 &&
    kept.compressionRunTelemetry === 60,
  parsed.success
    ? JSON.stringify(NEW_FIELDS).replace(/"/g, "") +
        " -> " +
        JSON.stringify({
          domainCostHistory: kept.domainCostHistory,
          compressionCacheStats: kept.compressionCacheStats,
          compressionRunTelemetry: kept.compressionRunTelemetry,
        })
    : "refused"
);

if (parsed.success) updateDatabaseSettings(parsed.data as never);
const stored = getUserDatabaseSettings().retention;
check(
  "a save stores them and the cleanup reads them",
  stored.domainCostHistory === 90 &&
    stored.compressionCacheStats === 14 &&
    stored.compressionRunTelemetry === 60,
  `${stored.domainCostHistory}, ${stored.compressionCacheStats}, ${stored.compressionRunTelemetry}`
);

const oldShape = patchSchema.safeParse({ retention: OLD_RETENTION });
check("a save without them passes as before", oldShape.success === true);

const roundTrip = getUserDatabaseSettings();
const dashboardSave = patchSchema.safeParse({
  logs: roundTrip.logs,
  backup: roundTrip.backup,
  cache: roundTrip.cache,
  retention: roundTrip.retention,
  aggregation: roundTrip.aggregation,
  optimization: roundTrip.optimization,
});
check(
  "the dashboard save of what it read passes",
  dashboardSave.success === true,
  dashboardSave.success ? "" : JSON.stringify(dashboardSave.error.issues[0]?.path)
);

for (const bad of [0, -1, 1.5]) {
  const result = patchSchema.safeParse({
    retention: { ...OLD_RETENTION, domainCostHistory: bad },
  });
  check(`a period of ${bad} days is refused`, result.success === false);
}

if (failed) process.exitCode = 1;
