// POST /api/settings/import-json restores a JSON backup. It already leaves out the password and
// requireLogin, as the settings page asks for the current password before those change. The other
// settings that decide who can get in (OIDC sign-in and the local-only bypass) are guarded the same
// way on the settings page, so an import must not change them either: otherwise a backup file is a
// way around the password question. Every other setting in the file is still restored.
// In-process, no server, no network. Run from the repository root:
//   DATA_DIR=$(mktemp -d) npx tsx --tsconfig tsconfig.json tests/checks/check-w2-import-gate.mts
process.env.JWT_SECRET ||= "fake-check-jwt-secret-" + "000000000000000000000000";
delete process.env.INITIAL_PASSWORD;
const write = (line: string) => process.stdout.write(line + "\n");
for (const k of ["log", "info", "warn", "debug", "error"] as const) console[k] = () => {};
let failed = 0;
const check = (name: string, ok: boolean, detail = "") => {
  if (!ok) failed++;
  write(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`);
};

const { POST } = await import("../../src/app/api/settings/import-json/route.ts");
const { signDashboardSession } = await import("../../src/server/auth/dashboardSession.ts");
const { getSettings, updateSettings } = await import("../../src/lib/db/settings.ts");
const { hashManagementPassword } = await import("../../src/lib/auth/managementPassword.ts");

await updateSettings({
  password: await hashManagementPassword("made-up-" + "owner-password"),
  requireLogin: true,
  oidcEnabled: false,
  oidcIssuer: "https://idp.shop.example",
  oidcClientId: "shop-dashboard",
  oidcAllowedSubjects: ["owner@shop.example"],
  localOnlyManageScopeBypassEnabled: false,
  localOnlyManageScopeBypassPrefixes: [],
  theme: "light",
});
const guarded = [
  "oidcEnabled",
  "oidcIssuer",
  "oidcClientId",
  "oidcClientSecret",
  "oidcAllowedSubjects",
  "localOnlyManageScopeBypassEnabled",
  "localOnlyManageScopeBypassPrefixes",
  "password",
  "requireLogin",
];
const snapshot = async () => {
  const s = (await getSettings()) as Record<string, unknown>;
  return Object.fromEntries(guarded.map((k) => [k, JSON.stringify(s[k])]));
};
const before = await snapshot();

const cookie = `auth_token=${await signDashboardSession()}`;
const backup = {
  settings: {
    oidcEnabled: true,
    oidcIssuer: "https://idp.alpha.example",
    oidcClientId: "alpha-client",
    oidcClientSecret: "made-up-" + "alpha-secret",
    oidcAllowedSubjects: ["intruder@alpha.example"],
    localOnlyManageScopeBypassEnabled: true,
    localOnlyManageScopeBypassPrefixes: ["/api/settings/"],
    password: "made-up-" + "plain",
    requireLogin: false,
    theme: "dark",
    instanceName: "shop gateway",
  },
};
const res = await POST(
  new Request("http://localhost/api/settings/import-json", {
    method: "POST",
    headers: { "content-type": "application/json", origin: "http://localhost", cookie },
    body: JSON.stringify(backup),
  })
);
check("the import answers 200", res.status === 200, `status ${res.status}`);

const after = await snapshot();
for (const key of guarded) {
  // The stored password is a hash: say only whether it changed.
  const detail = key === "password" ? "" : `${before[key]} -> ${after[key]}`;
  check(`${key} is not changed by an import`, after[key] === before[key], detail);
}
const s = (await getSettings()) as Record<string, unknown>;
check(
  "the other settings of the file are restored",
  s.theme === "dark" && s.instanceName === "shop gateway",
  `theme ${String(s.theme)} name ${String(s.instanceName)}`
);

write(failed ? `${failed} failed` : "all passed");
process.exit(failed ? 1 : 0);
