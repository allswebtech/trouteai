// PATCH /api/settings refuses a CLIProxyAPI address that points into the private network or at a
// cloud metadata address. A refused address must not be saved: the CLIProxyAPI executor reads
// `cliproxyapi_url` straight from the settings, so a saved address is used even though the
// answer said 400. A loopback address (CLIProxyAPI's default place) is still saved.
// In-process, no server, no network. Run from the repository root:
//   DATA_DIR=$(mktemp -d) npx tsx --tsconfig tsconfig.json tests/checks/check-w2-cliproxy-url.mts
process.env.JWT_SECRET ||= "fake-check-jwt-secret-" + "000000000000000000000000";
const write = (line: string) => process.stdout.write(line + "\n");
for (const k of ["log", "info", "warn", "debug", "error"] as const) console[k] = () => {};
let failed = 0;
const check = (name: string, ok: boolean, detail = "") => {
  if (!ok) failed++;
  write(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`);
};

const { PATCH } = await import("../../src/app/api/settings/route.ts");
const { signDashboardSession } = await import("../../src/server/auth/dashboardSession.ts");
const { getSettings } = await import("../../src/lib/db/settings.ts");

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
const storedUrl = async () => ((await getSettings()) as Record<string, unknown>).cliproxyapi_url;

const good = "http://127.0.0.1:8317";
let res = await patch({ cliproxyapi_url: good });
check("a loopback CLIProxyAPI address is accepted", res.status === 200, `status ${res.status}`);
check("the loopback address is saved", (await storedUrl()) === good, String(await storedUrl()));

for (const bad of ["http://10.0.0.5:8317", "http://169.254.169.254/latest", "http://192.168.1.20:8317"]) {
  res = await patch({ cliproxyapi_url: bad });
  check(`${bad} is refused with 400`, res.status === 400, `status ${res.status}`);
  const now = await storedUrl();
  check(`${bad} is not saved after the refusal`, now === good, `stored ${String(now)}`);
}

// A refused address in a PATCH that also changes another setting changes nothing of it either:
// the answer is an error, so the dashboard shows the old values.
const before = ((await getSettings()) as Record<string, unknown>).cliproxyapi_fallback_codes;
res = await patch({ cliproxyapi_url: "http://10.1.2.3:8317", cliproxyapi_fallback_codes: "500,502" });
const after = ((await getSettings()) as Record<string, unknown>).cliproxyapi_fallback_codes;
check(
  "a refused PATCH leaves the other settings in it unsaved",
  res.status === 400 && after === before,
  `status ${res.status} before ${String(before)} after ${String(after)}`
);

res = await patch({ cliproxyapi_fallback_codes: "500,502" });
check(
  "a PATCH without an address still saves",
  res.status === 200 &&
    ((await getSettings()) as Record<string, unknown>).cliproxyapi_fallback_codes === "500,502",
  `status ${res.status}`
);

write(failed ? `${failed} failed` : "all passed");
process.exit(failed ? 1 : 0);
