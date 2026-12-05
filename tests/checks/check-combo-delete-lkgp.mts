// Deleting a combo deletes its "last known good" rows (the account that answered it last), and
// only its own: another combo, also one whose name starts the same way, keeps its rows. Before,
// the rows of a deleted combo stayed in the database for good. In-process, a throwaway data
// folder. Run from the repository root:
//   sh tests/checks/run.sh check-combo-delete-lkgp.mts
for (const level of ["log", "info", "debug", "warn"] as const) console[level] = () => {};
const { createCombo, deleteCombo } = await import("../../src/lib/db/combos.ts");
const { getLKGP, setLKGP } = await import("../../src/lib/db/settings/lkgp.ts");
const { getDbInstance } = await import("../../src/lib/db/core.ts");

let failed = 0;
const check = (name: string, ok: boolean, detail = "") => {
  if (!ok) failed++;
  process.stdout.write(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}\n`);
};
const rowsOf = (comboName: string) =>
  (
    getDbInstance().prepare("SELECT key FROM key_value WHERE namespace = 'lkgp'").all() as Array<{
      key: string;
    }>
  ).filter((r) => r.key.startsWith(`${comboName}:`)).length;

const step = { kind: "model", model: "openai/fake-model-a", providerId: "openai" };
// "team_b" is deleted. "team b" matches it when "_" is read as a wildcard; "team" starts it.
const names = ["team_b", "team b", "team"];
const ids: Record<string, string> = {};
for (const name of names) {
  const combo = (await createCombo({ name, models: [step] })) as { id: string };
  ids[name] = combo.id;
  await setLKGP(name, combo.id, "openai", "conn-one");
  await setLKGP(name, "openai/fake-model-a|conn-one", "openai", "conn-one");
}
check("before: the combo has its two rows", rowsOf("team_b") === 2, `${rowsOf("team_b")}`);

const deleted = await deleteCombo(ids["team_b"]);
check("the combo is deleted", deleted === true);
check(
  "its last known good rows are deleted with it",
  rowsOf("team_b") === 0,
  `${rowsOf("team_b")} left`
);
check(
  "its last known good account is no longer found",
  (await getLKGP("team_b", ids["team_b"])) === null
);
check(
  "the rows of other combos are kept, also one whose name differs only by the underscore",
  rowsOf("team b") === 2 && rowsOf("team") === 2,
  `team b ${rowsOf("team b")}, team ${rowsOf("team")}`
);
check(
  "deleting a combo that is not there deletes nothing",
  (await deleteCombo("no-such-id")) === false && rowsOf("team b") === 2 && rowsOf("team") === 2
);
process.exit(failed ? 1 : 0);
