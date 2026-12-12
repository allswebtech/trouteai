// "Import from this computer" for Kiro (GET /api/oauth/kiro/auto-import) reads this computer's own
// Kiro sign-in files and saves them as an account. Only someone at this computer may start it:
// from another machine it is refused before any sign-in check, even with a dashboard session, and
// the local-only bypass list cannot open it (neither the path itself nor a parent such as
// /api/oauth/). The other Kiro routes keep their behaviour; the Cursor import and the export
// archive start a process here, so the bypass list cannot open them either.
// In-process, no server, no network. Run from the repository root:
//   sh tests/checks/run.sh check-kiro-auto-import-local.mts
import { randomUUID } from "node:crypto";

process.env.INITIAL_PASSWORD = "Check-Pass-123";
process.env.JWT_SECRET ||= "fake-check-jwt-secret-" + "000000000000000000000000";
process.env.TROUTEAI_PEER_STAMP_TOKEN = randomUUID();
const write = (line: string) => process.stdout.write(line + "\n");
for (const k of ["log", "info", "warn", "debug", "error"] as const) console[k] = () => {};
let failed = 0;
const check = (name: string, ok: boolean, detail = "") => {
  if (!ok) failed++;
  write(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`);
};

const { stampPeerIp } = await import("../../scripts/dev/peer-stamp.mjs");
const { managementPolicy } = await import("../../src/server/authz/policies/management.ts");
const { classifyRoute } = await import("../../src/server/authz/classify.ts");
const { isLocalOnlyPath, isLocalOnlyBypassableByManageScope } =
  await import("../../src/server/authz/routeGuard.ts");
const { SPAWN_CAPABLE_PREFIXES, isSpawnCapableBypassPrefix } =
  await import("../../src/shared/constants/spawnCapablePrefixes.ts");
const { updateSettingsSchema } = await import("../../src/shared/validation/settingsSchemas.ts");
const { applyRuntimeSettings } = await import("../../src/lib/config/runtimeSettings.ts");
const { signDashboardSession } = await import("../../src/server/auth/dashboardSession.ts");
const { updateSettings } = await import("../../src/lib/db/settings.ts");

await updateSettings({ requireLogin: true });
const cookie = `auth_token=${await signDashboardSession()}`;
const KIRO = "/api/oauth/kiro/auto-import";
const CURSOR = "/api/oauth/cursor/auto-import";

// A request as the authz pipeline gets it: stamped by the server with its socket address.
function request(path: string, socket: string, withSession: boolean) {
  const raw: { headers: Record<string, string>; socket: { remoteAddress: string } } = {
    headers: { host: socket === "127.0.0.1" ? "localhost:20017" : "gw.example.test" },
    socket: { remoteAddress: socket },
  };
  if (withSession) raw.headers.cookie = cookie;
  stampPeerIp(raw);
  const headers = new Headers();
  for (const [k, v] of Object.entries(raw.headers)) headers.set(k, String(v));
  return new Request(`http://127.0.0.1${path}`, { method: "GET", headers });
}
async function outcome(path: string, socket: string, withSession: boolean) {
  return managementPolicy.evaluate({
    request: request(path, socket, withSession),
    classification: classifyRoute(path, "GET"),
    requestId: "check",
  });
}
const refusedAsLocalOnly = (o: { allow: boolean; status?: number }) =>
  o.allow === false && o.status === 403;

// ── Which paths are local-only ──────────────────────────────────────────────────────────
check("the Kiro import is a local-only path", isLocalOnlyPath(KIRO));
check("…with a trailing slash too", isLocalOnlyPath(`${KIRO}/`));
check("…for GET and for POST", isLocalOnlyPath(KIRO, "GET") && isLocalOnlyPath(KIRO, "POST"));
for (const other of [
  "/api/oauth/kiro/import",
  "/api/oauth/kiro/api-key",
  "/api/oauth/kiro/social-exchange",
  "/api/oauth/kiro",
]) {
  check(`${other} stays a normal management path`, !isLocalOnlyPath(other));
}
check("the Cursor import is still local-only", isLocalOnlyPath(CURSOR));

// ── The gate itself ─────────────────────────────────────────────────────────────────────
const remoteWithSession = await outcome(KIRO, "203.0.113.9", true);
check(
  "another machine with a dashboard session is refused (403)",
  refusedAsLocalOnly(remoteWithSession),
  JSON.stringify(remoteWithSession)
);
check(
  "another machine without a session is refused (403)",
  refusedAsLocalOnly(await outcome(KIRO, "203.0.113.9", false))
);
const local = await outcome(KIRO, "127.0.0.1", true);
check("this computer with a session passes the gate", local.allow === true, JSON.stringify(local));
check(
  "a remote session still reaches the other Kiro routes",
  (await outcome("/api/oauth/kiro/import", "203.0.113.9", true)).allow === true
);

// ── The bypass list cannot open it ──────────────────────────────────────────────────────
await applyRuntimeSettings(
  {
    localOnlyManageScopeBypassEnabled: true,
    localOnlyManageScopeBypassPrefixes: ["/api/oauth/cursor/"],
  },
  { force: true, source: "check" }
);
check(
  "with /api/oauth/cursor/ in the bypass list the Cursor import stays refused (it starts a process)",
  refusedAsLocalOnly(await outcome(CURSOR, "203.0.113.9", true)) &&
    !isLocalOnlyBypassableByManageScope(CURSOR)
);
check(
  "…and the Kiro import stays refused",
  refusedAsLocalOnly(await outcome(KIRO, "203.0.113.9", true)) &&
    !isLocalOnlyBypassableByManageScope(KIRO)
);
// A parent of the Kiro import would reach it, so such a prefix is ignored as a whole.
await applyRuntimeSettings(
  { localOnlyManageScopeBypassEnabled: true, localOnlyManageScopeBypassPrefixes: ["/api/oauth/"] },
  { force: true, source: "check" }
);
check(
  "bypass prefix /api/oauth/ opens neither import",
  refusedAsLocalOnly(await outcome(KIRO, "203.0.113.9", true)) &&
    refusedAsLocalOnly(await outcome(CURSOR, "203.0.113.9", true))
);
for (const prefix of [KIRO, `${KIRO}/`, "/api/oauth/kiro/", "/api/oauth/kiro/auto"]) {
  await applyRuntimeSettings(
    { localOnlyManageScopeBypassEnabled: true, localOnlyManageScopeBypassPrefixes: [prefix] },
    { force: true, source: "check" }
  );
  check(
    `bypass prefix ${prefix} does not open it`,
    refusedAsLocalOnly(await outcome(KIRO, "203.0.113.9", true))
  );
}
await applyRuntimeSettings(
  { localOnlyManageScopeBypassEnabled: false, localOnlyManageScopeBypassPrefixes: [] },
  { force: true, source: "check" }
);

// ── Saving such a bypass prefix is refused ──────────────────────────────────────────────
check("the Kiro import is in the never-bypass list", SPAWN_CAPABLE_PREFIXES.includes(KIRO));
const saves = (prefix: string) =>
  updateSettingsSchema.safeParse({ localOnlyManageScopeBypassPrefixes: [prefix] }).success;
for (const prefix of [
  KIRO,
  `${KIRO}/`,
  `${KIRO}/more`,
  "/api/oauth/kiro/",
  "/api/oauth/kiro",
  "/api/oauth/kiro/auto",
  "/api/oauth/",
  "/api/",
  "/",
  "",
]) {
  check(`saving bypass prefix "${prefix}" is refused`, !saves(prefix));
}
for (const prefix of [CURSOR, "/api/db-backups/exportAll", "/api/oauth/cursor/"]) {
  check(`saving bypass prefix "${prefix}" is refused (it reaches a process start)`, !saves(prefix));
}
check(
  "a read-only prefix may still be saved",
  saves("/api/resilience/connections")
);
check(
  "the helper says the same for a sibling name",
  !isSpawnCapableBypassPrefix("/api/oauth/kiro/import") &&
    isSpawnCapableBypassPrefix("/api/oauth/cursor/")
);

// A list saved before such a path was refused (it holds "/api/oauth/" or "/api/") must not lock the
// access page: the page leaves refused rows out of every save, so a save without them, or one that
// only turns the bypass off, is accepted; every row can be removed.
{
  const { savableBypassPrefixes } =
    await import("../../src/shared/constants/spawnCapablePrefixes.ts");
  const saved = ["/api/oauth/", "/api/my-route/", "/api/", KIRO];
  const kept = savableBypassPrefixes(saved);
  check(
    "a saved list loses only its refused rows",
    JSON.stringify(kept) === JSON.stringify(["/api/my-route/"]),
    JSON.stringify(kept)
  );
  for (const enabled of [true, false]) {
    const parsed = updateSettingsSchema.safeParse({
      localOnlyManageScopeBypassEnabled: enabled,
      localOnlyManageScopeBypassPrefixes: kept,
    });
    check(
      `the page's save is accepted with the bypass ${enabled ? "on" : "off"}`,
      parsed.success === true
    );
  }
  check(
    "the whole saved list is still refused by the schema",
    updateSettingsSchema.safeParse({ localOnlyManageScopeBypassPrefixes: saved }).success === false
  );
  const page = (await import("node:fs")).readFileSync(
    "src/app/(dashboard)/dashboard/settings/components/AuthzSection.tsx",
    "utf8"
  );
  check(
    "the access page saves the list without refused rows",
    /localOnlyManageScopeBypassPrefixes:\s*savableBypassPrefixes\(draftPrefixes\)/.test(page)
  );
  check(
    "the access page never disables Remove for a refused row",
    !/disabled=\{locked/.test(page) &&
      !/if \(isSpawnCapableBypassPrefix\(prefix\)\) return;/.test(page)
  );
}

write(failed ? `\n${failed} FAILED` : "\nall passed");
process.exit(failed ? 1 : 0);
