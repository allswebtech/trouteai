// PATCH /api/settings asks for the current password before a change that widens who can get in
// (requireLogin, a new password, oidcEnabled, oidcClientSecret). The sign-in provider's issuer, the
// client id and the list of allowed subjects decide who can sign in with OIDC just as much: with
// OIDC on, a new issuer that the caller runs, or the caller's own subject in the list, gives a
// lasting sign-in. So they need the current password too. Other settings still save without it.
// In-process, no server, no network. Run from the repository root:
//   DATA_DIR=$(mktemp -d) npx tsx --tsconfig tsconfig.json tests/checks/check-w2-oidc-gate.mts
process.env.JWT_SECRET ||= "fake-check-jwt-secret-" + "000000000000000000000000";
delete process.env.INITIAL_PASSWORD;
const write = (line: string) => process.stdout.write(line + "\n");
for (const k of ["log", "info", "warn", "debug", "error"] as const) console[k] = () => {};
let failed = 0;
const check = (name: string, ok: boolean, detail = "") => {
  if (!ok) failed++;
  write(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`);
};

const { PATCH } = await import("../../src/app/api/settings/route.ts");
const { signDashboardSession } = await import("../../src/server/auth/dashboardSession.ts");
const { getSettings, updateSettings } = await import("../../src/lib/db/settings.ts");
const { hashManagementPassword } = await import("../../src/lib/auth/managementPassword.ts");

const password = "made-up-" + "owner-password";
await updateSettings({
  password: await hashManagementPassword(password),
  requireLogin: true,
  oidcEnabled: true,
  oidcIssuer: "https://idp.shop.example",
  oidcClientId: "shop-dashboard",
  oidcClientSecret: "made-up-" + "client-secret",
  oidcAllowedSubjects: ["owner@shop.example"],
});

const cookie = `auth_token=${await signDashboardSession()}`;
async function patch(body: unknown) {
  const res = await PATCH(
    new Request("http://localhost/api/settings", {
      method: "PATCH",
      headers: { "content-type": "application/json", origin: "http://localhost", cookie },
      body: JSON.stringify(body),
    })
  );
  return { status: res.status, body: (await res.json().catch(() => null)) as any };
}
const stored = async () => (await getSettings()) as Record<string, unknown>;

for (const [key, value] of [
  ["oidcIssuer", "https://idp.alpha.example"],
  ["oidcClientId", "alpha-client"],
  ["oidcAllowedSubjects", ["intruder@alpha.example"]],
] as const) {
  const before = JSON.stringify((await stored())[key]);
  const res = await patch({ [key]: value });
  check(
    `${key} without the current password is refused`,
    res.status === 400 && res.body?.error?.code === "PASSWORD_REQUIRED",
    `status ${res.status} ${JSON.stringify(res.body?.error ?? null).slice(0, 80)}`
  );
  const after = JSON.stringify((await stored())[key]);
  check(`${key} is unchanged after the refusal`, after === before, `${before} -> ${after}`);
  const wrong = await patch({ [key]: value, currentPassword: "made-up-" + "wrong" });
  check(`${key} with a wrong password is refused`, wrong.status === 401, `status ${wrong.status}`);
}

let res = await patch({ oidcAllowedSubjects: ["owner@shop.example", "second@shop.example"], currentPassword: password });
check(
  "with the current password the allowed subjects are saved",
  res.status === 200 &&
    JSON.stringify((await stored()).oidcAllowedSubjects) ===
      JSON.stringify(["owner@shop.example", "second@shop.example"]),
  `status ${res.status}`
);

res = await patch({ theme: "dark" });
check(
  "a setting that does not widen access still saves without the password",
  res.status === 200 && (await stored()).theme === "dark",
  `status ${res.status}`
);

write(failed ? `${failed} failed` : "all passed");
process.exit(failed ? 1 : 0);
