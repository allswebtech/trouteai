// The param filters card on a provider page tells the person what happened: "saved", "reset", or
// why loading or saving failed. The notification store has success/error/warning/info and no
// `notify` method, so a call to notify.notify throws: no message appears, and the throw in the
// catch branch leaves an unhandled rejection. The card calls the store's own methods. In-process.
// Run from the repository root:
//   sh tests/checks/run.sh check-w2-param-filter-toast.mts
import fs from "node:fs";

const write = (line: string) => process.stdout.write(line + "\n");
for (const k of ["log", "info", "warn", "debug", "error"] as const) console[k] = () => {};
let failed = 0;
const check = (name: string, ok: boolean, detail = "") => {
  if (!ok) failed++;
  write(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`);
};

const { useNotificationStore } = await import("../../src/store/notificationStore.ts");
const store = useNotificationStore.getState() as unknown as Record<string, unknown>;

check("the store has no notify method", typeof store.notify === "undefined");
let thrown = "";
try {
  (store.notify as (m: string, type: string) => void)("Saved", "success");
} catch (e) {
  thrown = String((e as Error)?.message || e);
}
check("a call to notify.notify throws, so no message is shown", thrown.length > 0, thrown);

const before = useNotificationStore.getState().notifications.length;
useNotificationStore.getState().success("Saved");
useNotificationStore.getState().error("Failed to save: x");
const added = useNotificationStore.getState().notifications.slice(before);
check(
  "success and error add one message each, with their kind",
  added.length === 2 && added[0].type === "success" && added[1].type === "error",
  added.map((n) => `${n.type}:${n.message}`).join(", ")
);

const PAGE =
  "src/app/(dashboard)/dashboard/providers/[id]/components/ProviderParamFilterSection.tsx";
const lines = fs
  .readFileSync(PAGE, "utf8")
  .split("\n")
  .map((line, i) => (/\bnotify\.notify\(/.test(line) ? i + 1 : 0))
  .filter(Boolean);
check(
  "ProviderParamFilterSection.tsx calls no notify.notify",
  lines.length === 0,
  lines.length ? `lines ${lines.join(", ")}` : ""
);

write(failed ? `\n${failed} FAILED` : "\nall passed");
process.exit(failed ? 1 : 0);
