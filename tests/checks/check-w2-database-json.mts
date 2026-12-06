// PATCH and PUT /api/settings/database read the JSON body inside the server-error catch, so a
// body that is not JSON answered 500 "Failed to update database settings". It answers 400
// "Invalid JSON body" now, as cache-config and the other settings routes do. A good request
// gives the same answer as before. In-process, no server, no network. Run from the repository root:
//   DATA_DIR=$(mktemp -d) npx tsx --tsconfig tsconfig.json tests/checks/check-w2-database-json.mts
process.env.JWT_SECRET ||= "fake-check-jwt-secret-" + "000000000000000000000000";
const write = (line: string) => process.stdout.write(line + "\n");
for (const k of ["log", "info", "warn", "debug", "error"] as const) console[k] = () => {};
let failed = 0;
const check = (name: string, ok: boolean, detail = "") => {
  if (!ok) failed++;
  write(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`);
};

const database = await import("../../src/app/api/settings/database/route.ts");
const { signDashboardSession } = await import("../../src/server/auth/dashboardSession.ts");

const cookie = `auth_token=${await signDashboardSession()}`;
const req = (method: string, body: string) =>
  new Request("http://localhost/api/settings/database", {
    method,
    headers: { "content-type": "application/json", origin: "http://localhost", cookie },
    body,
  }) as never;

let res = await database.PATCH(req("PATCH", "{not json"));
let text = await res.text();
check(
  "PATCH with a body that is not JSON answers 400",
  res.status === 400,
  `status ${res.status} ${text}`
);
check("it says the body is not JSON", text.includes("Invalid JSON body"), text);
res = await database.PUT(req("PUT", "{not json"));
text = await res.text();
check(
  "PUT with a body that is not JSON answers 400",
  res.status === 400,
  `status ${res.status} ${text}`
);

res = await database.PATCH(req("PATCH", "{}"));
text = await res.text();
check(
  "PATCH with {} still answers 200 with the settings",
  res.status === 200 && text.includes('"cache"'),
  `status ${res.status} ${text.slice(0, 60)}`
);
res = await database.PATCH(req("PATCH", JSON.stringify({ unknownSection: true })));
check("an unknown section still answers 400", res.status === 400, `status ${res.status}`);

write(failed ? `${failed} failed` : "all passed");
process.exit(failed ? 1 : 0);
