// GET /api/models/alias?alias=<name> answers for any name. The diagnostics headers put the name in
// X-Model-Alias-Resolved, and a header value must be Latin-1 without line breaks: a name such as
// "東京" made the route throw (no answer of its own, a 500) instead of saying it is not mapped.
// Such a name is now sent percent-encoded; a plain ASCII name is sent as it was.
// In-process on a throwaway data folder; no server, no network.
//   DATA_DIR=$(mktemp -d) npx tsx --tsconfig tsconfig.json tests/checks/check-w2-alias-header.mts
const write = (line: string) => process.stdout.write(line + "\n");
for (const k of ["log", "info", "warn", "debug"] as const) console[k] = () => {};
globalThis.fetch = (async () => new Response("{}", { status: 404 })) as never;
process.env.API_KEY_SECRET ||= "fake-check-secret-0000000000000000";
process.env.JWT_SECRET ||= "fake-check-jwt-secret-000000000000000000000000";

let failed = 0;
const check = (name: string, ok: boolean, detail = "") => {
  if (!ok) failed++;
  write(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`);
};

const { signDashboardSession } = await import("../../src/server/auth/dashboardSession.ts");
const cookie = `auth_token=${await signDashboardSession()}`;
const route = await import("../../src/app/api/models/alias/route.ts");
const ask = async (alias: string) => {
  const url = `http://localhost/api/models/alias?alias=${encodeURIComponent(alias)}`;
  try {
    const res = await route.GET(
      new Request(url, { headers: { origin: "http://localhost", cookie } })
    );
    const body = (await res.json().catch(() => null)) as { error?: { code?: string } } | null;
    return {
      status: res.status,
      code: body?.error?.code,
      header: res.headers.get("x-model-alias-resolved"),
    };
  } catch (error) {
    return { status: -1, code: `threw ${(error as Error).name}`, header: null };
  }
};

const ascii = await ask("no-such-model-alpha");
check(
  "an unknown ASCII name answers 404 MODEL_NOT_MAPPED",
  ascii.status === 404 && ascii.code === "MODEL_NOT_MAPPED",
  JSON.stringify(ascii)
);
check("an ASCII name is sent in the header as it was", ascii.header === "no-such-model-alpha");

for (const name of ["東京", "café-модель", "a\nb"]) {
  const got = await ask(name);
  check(
    `the name ${JSON.stringify(name)} answers 404 MODEL_NOT_MAPPED`,
    got.status === 404 && got.code === "MODEL_NOT_MAPPED",
    JSON.stringify(got)
  );
  check(
    `the name ${JSON.stringify(name)} is sent percent-encoded`,
    got.header === encodeURIComponent(name),
    String(got.header)
  );
}

write(failed ? `${failed} failed` : "all passed");
