// Settings, Proxies, Documentation: the bulk import format it shows is the one the import reads.
// The tab showed `type|host|port|user|pass|name`, but the import reads NAME|HOST|PORT|USERNAME|
// PASSWORD|TYPE (as the import box itself says). A line written as the tab showed was refused
// ("type" is read from the last field, the name) or kept with the type as its name.
// The tab runs on page-hooks.mts; its field order builds a line for the real parser. In-process.
// Run from the repository root:
//   sh tests/checks/run.sh check-w2-proxy-doc-format.mts
import { find, mount, textOf } from "./page-hooks.mts";

const write = (line: string) => process.stdout.write(line + "\n");
for (const k of ["log", "info", "warn", "debug", "error"] as const) console[k] = () => {};
let failed = 0;
const check = (name: string, ok: boolean, detail = "") => {
  if (!ok) failed++;
  write(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`);
};

const { default: DocumentationTab } =
  await import("../../src/app/(dashboard)/dashboard/settings/components/proxy/DocumentationTab.tsx");
const { parseBulkImportText } =
  await import("../../src/app/(dashboard)/dashboard/settings/components/parseBulkProxyImport.ts");

const tree = mount(DocumentationTab).render();
const format = textOf(find(tree, (el) => el.type === "code" && textOf(el).includes("|")));
check("the tab shows a bar-separated format", format.includes("|"), format);

// One value for each field name the tab shows.
const values: Record<string, string> = {
  name: "shop",
  host: "203.0.113.5",
  port: "8080",
  user: "alpha",
  pass: "pw",
  type: "http",
  region: "eu",
  status: "active",
  notes: "example",
};
const fields = format.split("|").map((f) => f.trim().toLowerCase());
check(
  "every field name of the format is known",
  fields.every((f) => f in values),
  fields.join(",")
);
const line = fields.map((f) => values[f] ?? "").join("|");
const result = parseBulkImportText(line);
const entry = result.entries[0];
check(
  "a line written in the shown order is accepted",
  result.entries.length === 1 && result.errors.length === 0,
  `${line} -> ${JSON.stringify(result.errors)}`
);
check(
  "the name, the type and the login land in their fields",
  entry?.name === "shop" &&
    entry?.type === "http" &&
    entry?.host === "203.0.113.5" &&
    entry?.port === 8080 &&
    entry?.username === "alpha" &&
    entry?.password === "pw",
  JSON.stringify(entry ?? null)
);

write(failed ? `\n${failed} FAILED` : "\nall passed");
process.exit(failed ? 1 : 0);
