// The old settings address /dashboard/settings?tab=<name> sends the browser to the page of that
// name, and an unknown name (or no name) to the general page. A name that is only a built-in property of every
// object (toString, constructor, __proto__) is an unknown name too: it must not become the
// address. In-process, no server. Run from the repository root:
//   sh tests/checks/run.sh check-w2-settings-tab.mts
const write = (line: string) => process.stdout.write(line + "\n");
for (const k of ["log", "info", "warn", "debug", "error"] as const) console[k] = () => {};
let failed = 0;
const check = (name: string, ok: boolean, detail = "") => {
  if (!ok) failed++;
  write(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`);
};

const { default: SettingsPage } =
  await import("../../src/app/(dashboard)/dashboard/settings/page.tsx");

// redirect() throws; its digest is "NEXT_REDIRECT;<type>;<address>;<status>;".
async function target(tab: string | undefined): Promise<string> {
  try {
    await SettingsPage({ searchParams: Promise.resolve(tab === undefined ? {} : { tab }) });
    return "(no redirect)";
  } catch (e) {
    const digest = String((e as { digest?: unknown })?.digest || "");
    return digest.startsWith("NEXT_REDIRECT;") ? digest.split(";")[2] : `(threw ${String(e)})`;
  }
}

const KNOWN: Array<[string, string]> = [
  ["general", "/dashboard/settings/general"],
  ["security", "/dashboard/settings/security"],
  ["featureFlags", "/dashboard/settings/feature-flags"],
  ["sidebar", "/dashboard/settings/sidebar"],
];
for (const [tab, expected] of KNOWN) {
  const got = await target(tab);
  check(`?tab=${tab} opens its page`, got === expected, got);
}

for (const tab of [
  "no-such-tab",
  "toString",
  "constructor",
  "__proto__",
  "hasOwnProperty",
  "valueOf",
]) {
  const got = await target(tab);
  check(`?tab=${tab} opens the general page`, got === "/dashboard/settings/general", got);
}

check(
  "no ?tab opens the general page",
  (await target(undefined)) === "/dashboard/settings/general"
);

write(failed ? `\n${failed} FAILED` : "\nall passed");
process.exit(failed ? 1 : 0);
