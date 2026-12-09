// Settings > Pricing, "models.dev" sync: POST /api/settings/models-dev with an unknown action or a
// field of the wrong type answers 400 with the reason, as every other settings route does, not
// 500 with an empty answer. A valid action still works. In-process, no network (no sync is run).
// Run from the repository root:
//   sh tests/checks/run.sh check-handoff-src-models-dev-400.mts
process.env.JWT_SECRET ||= "fake-check-jwt-secret-" + "000000000000000000000000";
const write = (line: string) => process.stdout.write(line + "\n");
for (const k of ["log", "info", "warn", "debug", "error"] as const) console[k] = () => {};
let failed = 0;
const check = (name: string, ok: boolean, detail = "") => {
  if (!ok) failed++;
  write(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`);
};

const { POST } = await import("../../src/app/api/settings/models-dev/route.ts");
const { signDashboardSession } = await import("../../src/server/auth/dashboardSession.ts");
const { updateSettings } = await import("../../src/lib/db/settings.ts");
await updateSettings({ requireLogin: true });
const cookie = `auth_token=${await signDashboardSession()}`;

const post = async (body: unknown) => {
  try {
    const res = await POST(
      new Request("http://localhost/api/settings/models-dev", {
        method: "POST",
        headers: { "content-type": "application/json", cookie },
        body: JSON.stringify(body),
      }) as never
    );
    if (!res) return { status: 500, body: null as unknown };
    const text = await res.text();
    return { status: res.status, body: text ? (JSON.parse(text) as unknown) : null };
  } catch (err) {
    return { status: 500, body: String(err) };
  }
};
const hasReason = (body: unknown) => {
  const error = (body as { error?: unknown } | null)?.error;
  return typeof error === "string" ? error.length > 0 : !!error && typeof error === "object";
};

for (const [name, body] of [
  ["an unknown action", { action: "explode" }],
  ["no action", {}],
  ["dryRun as a string", { action: "sync", dryRun: "yes" }],
  ["syncCapabilities as a number", { action: "sync", syncCapabilities: 1 }],
  ["a body that is an array", [{ action: "sync" }]],
  ["a body that is null", null],
] as const) {
  const res = await post(body);
  check(
    `${name}: 400 with the reason`,
    res.status === 400 && hasReason(res.body),
    JSON.stringify(res)
  );
}

const stop = await post({ action: "stop" });
check("a valid action still answers 200", stop.status === 200, JSON.stringify(stop));

write(failed ? `\n${failed} FAILED` : "\nall passed");
process.exit(failed ? 1 : 0);
