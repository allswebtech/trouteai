// DELETE /api/providers (delete the selected accounts) checked only that ids is a non-empty list,
// not that each id is text. An object as id answered 500; an id next to a value that is not text
// deleted that account and answered 200; a body of null threw before any answer. Such requests
// answer 400 "ids must be a non-empty array of connection IDs" now and delete nothing, as
// PATCH /api/providers already refuses them. A list of text ids gives the same answer as before.
// In-process, no server, no network. Run from the repository root:
//   DATA_DIR=$(mktemp -d) npx tsx --tsconfig tsconfig.json tests/checks/check-w2-provider-delete-ids.mts
process.env.JWT_SECRET ||= "fake-check-jwt-secret-" + "000000000000000000000000";
const write = (line: string) => process.stdout.write(line + "\n");
for (const k of ["log", "info", "warn", "debug", "error"] as const) console[k] = () => {};
let failed = 0;
const check = (name: string, ok: boolean, detail = "") => {
  if (!ok) failed++;
  write(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`);
};

const providers = await import("../../src/app/api/providers/route.ts");
const { createProviderConnection, getProviderConnectionById } =
  await import("../../src/lib/db/providers.ts");
const { signDashboardSession } = await import("../../src/server/auth/dashboardSession.ts");

const cookie = `auth_token=${await signDashboardSession()}`;
async function del(body: string) {
  try {
    const res = await providers.DELETE(
      new Request("http://localhost/api/providers", {
        method: "DELETE",
        headers: { "content-type": "application/json", origin: "http://localhost", cookie },
        body,
      })
    );
    return { status: res.status, text: await res.text() };
  } catch (err) {
    return { status: -1, text: `threw ${err instanceof Error ? err.message : String(err)}` };
  }
}

const conn = (await createProviderConnection({
  provider: "openai",
  authType: "apikey",
  name: "shop-delete",
  apiKey: "fake-openai-" + "delete-0000",
  isActive: true,
})) as { id: string };

const bad: Array<[string, string]> = [
  ["an object as id", JSON.stringify({ ids: [{ id: conn.id }] })],
  ["an id next to a list", JSON.stringify({ ids: [conn.id, ["x"]] })],
  ["an id next to a number", JSON.stringify({ ids: [conn.id, 7] })],
  ["null as id", JSON.stringify({ ids: [null] })],
  ["a body of null", "null"],
];
for (const [name, body] of bad) {
  const r = await del(body);
  check(`${name} answers 400`, r.status === 400, `status ${r.status} ${r.text.slice(0, 80)}`);
  check(`${name} deletes nothing`, !!(await getProviderConnectionById(conn.id)));
}

let r = await del(JSON.stringify({ ids: ["no-such-id"] }));
check(
  "an unknown id still answers 200 with 0 deleted",
  r.status === 200 && r.text.includes('"deleted":0'),
  r.text
);
r = await del(JSON.stringify({ ids: [] }));
check("an empty list still answers 400", r.status === 400, `status ${r.status}`);
r = await del(JSON.stringify({ ids: [conn.id] }));
check(
  "a text id is deleted with 200",
  r.status === 200 && r.text.includes('"deleted":1'),
  r.text.slice(0, 80)
);
check("the account is gone", !(await getProviderConnectionById(conn.id)));

write(failed ? `${failed} failed` : "all passed");
process.exit(failed ? 1 : 0);
