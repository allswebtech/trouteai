// The storage settings page (/dashboard/settings/general) has a "Tidy-up hour (0-23)" field. Hour
// 0 (midnight) is allowed by the route, but the field turned a typed 0 into 2, so midnight could
// never be chosen. This runs the field's own change handler, read from the page. In-process, no
// server. Run from the repository root:
//   sh tests/checks/run.sh check-w2-vacuum-hour.mts
import fs from "node:fs";
import vm from "node:vm";

const write = (line: string) => process.stdout.write(line + "\n");
for (const k of ["log", "info", "warn", "debug", "error"] as const) console[k] = () => {};
let failed = 0;
const check = (name: string, ok: boolean, detail = "") => {
  if (!ok) failed++;
  write(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`);
};

const { databaseSettingsSchema } = await import("../../src/shared/validation/settingsSchemas.ts");
const hourSchema = databaseSettingsSchema.shape.optimization.shape.vacuumHour;
check("the route accepts hour 0 (midnight)", hourSchema.safeParse(0).success);

// The field's onChange, as written in the page.
const PAGE = "src/app/(dashboard)/dashboard/settings/components/SystemStorageTab.tsx";
const source = fs.readFileSync(PAGE, "utf8");
// The text between `onChange={` and the `}` that closes it, just before the field's className.
const field = source.slice(source.indexOf('aria-label={t("storageVacuumHour")}'));
const start = field.indexOf("onChange={") + "onChange={".length;
const handlerText = field.slice(start, field.lastIndexOf("}", field.indexOf("className=", start)));
let handler: ((e: { target: { value: string } }) => void) | null = null;
const saved: unknown[] = [];
try {
  handler = vm.runInNewContext(`(${handlerText})`, {
    setOptimization: (patch: { vacuumHour?: unknown }) => saved.push(patch.vacuumHour),
  });
} catch (e) {
  write(`could not read the handler: ${String(e)}`);
}
check("the field's change handler was found", typeof handler === "function", handlerText.trim());

const typed = (value: string) => {
  saved.length = 0;
  handler?.({ target: { value } });
  return saved[0];
};
check("typing 0 keeps hour 0", typed("0") === 0, JSON.stringify(typed("0")));
check("typing 5 keeps hour 5", typed("5") === 5, JSON.stringify(typed("5")));
check("an empty field still falls back to hour 2", typed("") === 2, JSON.stringify(typed("")));

write(failed ? `\n${failed} FAILED` : "\nall passed");
process.exit(failed ? 1 : 0);
