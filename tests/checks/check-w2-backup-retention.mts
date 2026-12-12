// Settings, Storage, Database backups: the "keep latest" and "delete older than" fields hold a
// number the backup route accepts. A typed value above the field's maximum (500 backups, 5000
// days) went to the route as typed; the route answers 400 with an error object, the storage tab
// put that object in its status line, and React cannot show an object, so the page stopped.
// The card runs on page-hooks.mts; its value goes to the real route. In-process, no server.
// Run from the repository root:
//   sh tests/checks/run.sh check-w2-backup-retention.mts
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { findAll, loadMessages, mount } from "./page-hooks.mts";

const write = (line: string) => process.stdout.write(line + "\n");
for (const k of ["log", "info", "warn", "debug", "error"] as const) console[k] = () => {};
let failed = 0;
const check = (name: string, ok: boolean, detail = "") => {
  if (!ok) failed++;
  write(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`);
};
type Json = any;

const words = loadMessages().settings;
const { updateSettings } = await import("../../src/lib/db/settings.ts");
await updateSettings({ requireLogin: false });
const route = await import("../../src/app/api/db-backups/route.ts");
const { default: Card } =
  await import("../../src/app/(dashboard)/dashboard/settings/components/DatabaseBackupRetentionCard.tsx");

const patch = async (body: unknown) => {
  const res = await route.PATCH(
    new Request("http://localhost/api/db-backups", {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    }) as never
  );
  return { status: res.status, body: (await res.json()) as Json };
};

// What the card keeps after one typed value, read through its own change handler.
function typeInto(label: string, typed: string) {
  let options = { keepLatest: 20, retentionDays: 0 };
  const props = {
    title: "Backups",
    storageHealth: { backupCount: 0, backupRetention: { maxFiles: 20, days: 0 } },
    backupCleanupOptions: options,
    setBackupCleanupOptions: (update: Json) => {
      options = typeof update === "function" ? update(options) : update;
    },
    saveBackupRetentionLoading: false,
    backupRetentionStatus: { type: "", message: "" },
    setBackupRetentionStatus: () => {},
    cleanupBackupsLoading: false,
    cleanupBackupsStatus: { type: "", message: "" },
    onSaveRetention: () => {},
    onCleanupBackups: () => {},
  };
  const tree = mount(Card, props).render();
  // The kit number field hands the typed number to onValueChange (its bounds apply only on blur).
  const input = findAll(
    tree,
    (el) => typeof el.props?.onValueChange === "function" && el.props.label === label
  )[0];
  input?.props.onValueChange(typed === "" ? null : Number(typed));
  return { found: !!input, options };
}

{
  // The route's answer to a value above its limit, as the storage tab would show it.
  const r = await patch({ keepLatest: 500 });
  let error = "";
  try {
    renderToStaticMarkup(createElement("div", null, r.body.error));
  } catch (e) {
    error = String((e as Error).message).slice(0, 60);
  }
  check(
    "the route refuses 500 backups with an error object the page cannot show",
    r.status === 400 && typeof r.body.error === "object" && !!error,
    `${r.status} ${error}`
  );
}
for (const [label, field, typed, max] of [
  [words.storageBackupKeepLatest, "keepLatest", "500", 200],
  [words.storageBackupDeleteOlderThan, "retentionDays", "5000", 3650],
] as const) {
  const { found, options } = typeInto(label, typed);
  check(`the "${label}" field is on the card`, found);
  check(
    `"${label}": ${typed} typed becomes the field's maximum ${max}`,
    options[field] === max,
    String(options[field])
  );
  const r = await patch(options);
  check(`"${label}": the route saves what the card holds`, r.status === 200, String(r.status));
}
{
  // Values inside the range stay as typed; the low end is clamped as before.
  check(
    "12 backups stay 12",
    typeInto(words.storageBackupKeepLatest, "12").options.keepLatest === 12
  );
  check(
    "0 backups become 1",
    typeInto(words.storageBackupKeepLatest, "0").options.keepLatest === 1
  );
  check(
    "30 days stay 30",
    typeInto(words.storageBackupDeleteOlderThan, "30").options.retentionDays === 30
  );
}

write(failed ? `\n${failed} FAILED` : "\nall passed");
process.exit(failed ? 1 : 0);
