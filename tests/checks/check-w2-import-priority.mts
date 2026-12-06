// "Import providers from file": every row the file parser accepts is one the import route's
// schema accepts too. The route checks the whole batch at once, so one row it refuses makes
// it answer 400 for all rows and nothing is imported; such a row belongs in the parser's own
// error list ("invalid priority"), where the person sees it before pressing Import.
// In-process, no server. Run from the repository root:
//   DATA_DIR=$(mktemp -d) npx tsx --tsconfig tsconfig.json tests/checks/check-w2-import-priority.mts
const write = (line: string) => process.stdout.write(line + "\n");
for (const k of ["log", "info", "warn", "debug", "error"] as const) console[k] = () => {};
let failed = 0;
const check = (name: string, ok: boolean, detail = "") => {
  if (!ok) failed++;
  write(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`);
};

const { parseProviderImportFile } =
  await import("../../src/app/(dashboard)/dashboard/providers/components/parseProviderImportFile.ts");
const { bulkImportProviderSchema } = await import("../../src/shared/validation/schemas/provider.ts");

const key = "test-" + "value";
const routeAccepts = (entries: unknown[]) => bulkImportProviderSchema.safeParse({ entries }).success;

// A whole-number priority: accepted by both.
const whole = parseProviderImportFile(`openai,shop,${key},,5`, "csv");
check("CSV priority 5 is parsed", whole.entries.length === 1 && whole.entries[0].priority === 5);
check("the route accepts the parsed row", routeAccepts(whole.entries));

// A fractional priority in CSV and in JSON.
const csv = parseProviderImportFile(`openai,alpha,${key},,5\nopenai,shop,${key},,2.5`, "csv");
check(
  "CSV priority 2.5 is a parse error on its line",
  csv.errors.some((e) => e.line === 2 && e.reason === "importErrorInvalidPriority"),
  JSON.stringify(csv.errors)
);
check(
  "the rows left after parsing are all ones the route accepts",
  routeAccepts(csv.entries),
  JSON.stringify(csv.entries.map((e) => e.priority))
);

const json = parseProviderImportFile(
  JSON.stringify([{ provider: "openai", name: "shop", apiKey: key, priority: 1.5 }]),
  "json"
);
check(
  "JSON priority 1.5 is a parse error",
  json.entries.length === 0 && json.errors[0]?.reason === "importErrorInvalidPriority",
  JSON.stringify(json.errors)
);

// Bounds as before.
for (const p of ["0", "101", "x"]) {
  const r = parseProviderImportFile(`openai,shop,${key},,${p}`, "csv");
  check(`CSV priority ${p} stays a parse error`, r.errors[0]?.reason === "importErrorInvalidPriority");
}
const none = parseProviderImportFile(`openai,shop,${key}`, "csv");
check("no priority stays allowed", none.entries.length === 1 && none.entries[0].priority === undefined);

write(failed ? `${failed} failed` : "all passed");
process.exit(failed ? 1 : 0);
