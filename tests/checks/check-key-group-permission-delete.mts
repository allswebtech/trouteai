// DELETE /api/keys/groups/<group>/permissions?permissionId=<rule> removes a model rule of that key
// group only. A rule id of another group is answered 404 and the rule stays; before, the group in
// the path was not looked at and any group's rule went. In-process, a throwaway database.
//   sh tests/checks/run.sh check-key-group-permission-delete.mts
for (const level of ["log", "info", "debug", "warn", "error"] as const) console[level] = () => {};

const route = await import("../../src/app/api/keys/groups/[id]/permissions/route.ts");
const { createKeyGroup, addGroupPermission, getGroupPermissions } =
  await import("../../src/lib/db/apiKeyGroups.ts");

let failed = 0;
const check = (name: string, ok: boolean, detail = "") => {
  if (!ok) failed++;
  process.stdout.write(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}\n`);
};

const groupA = createKeyGroup("group-a");
const groupB = createKeyGroup("group-b");
const rule = addGroupPermission(groupA.id, "gpt-*", "deny");

const remove = (groupId: string, permissionId: string) =>
  route.DELETE(
    new Request(
      `http://localhost/api/keys/groups/${groupId}/permissions?permissionId=${permissionId}`,
      { method: "DELETE" }
    ),
    { params: Promise.resolve({ id: groupId }) }
  );

{
  const res = await remove(groupB.id, rule.id);
  check("a rule of group A through group B's path is not found", res.status === 404, `status ${res.status}`);
  check(
    "and group A keeps it",
    getGroupPermissions(groupA.id).some((p) => p.id === rule.id),
    JSON.stringify(getGroupPermissions(groupA.id).map((p) => p.id))
  );
}
{
  const res = await remove(groupA.id, rule.id);
  check("through its own group the rule is removed", res.status === 200, `status ${res.status}`);
  check("and it is gone", !getGroupPermissions(groupA.id).some((p) => p.id === rule.id));
}
{
  const res = await remove(groupA.id, "no-such-rule");
  check("an unknown rule id is not found", res.status === 404, `status ${res.status}`);
}

process.exit(failed ? 1 : 0);
