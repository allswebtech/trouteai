// The home page quota card (ProviderQuotaWidget) and the limits page both show "Auto-refreshing
// 01:00" with the same countdown text. The home card had its own copy of the limits page
// helper; it now uses the one in ProviderLimits/formatters.ts, so both always read the same.
// In-process, no server. Run from the repository root:
//   sh tests/checks/run.sh check-w2-countdown-shared.mts
import fs from "node:fs";

const write = (line: string) => process.stdout.write(line + "\n");
for (const k of ["log", "info", "warn", "debug", "error"] as const) console[k] = () => {};
let failed = 0;
const check = (name: string, ok: boolean, detail = "") => {
  if (!ok) failed++;
  write(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`);
};

const { formatAutoRefreshCountdown } =
  await import("../../src/app/(dashboard)/dashboard/usage/components/ProviderLimits/formatters.ts");
for (const [ms, text] of [
  [60_000, "01:00"],
  [1, "00:01"],
  [125_400, "02:06"],
  [-5, "00:00"],
] as const) {
  const got = formatAutoRefreshCountdown(ms);
  check(`${ms} ms reads ${text}`, got === text, got);
}

const WIDGET = "src/app/(dashboard)/home/ProviderQuotaWidget.tsx";
const source = fs.readFileSync(WIDGET, "utf8");
check(
  "the home quota card has no copy of its own",
  !/function formatAutoRefreshCountdown\b/.test(source)
);
check(
  "the home quota card uses the limits page helper",
  /import \{[^}]*\bformatAutoRefreshCountdown\b[^}]*\} from "[^"]*ProviderLimits\/formatters"/.test(
    source
  ) && source.includes("formatAutoRefreshCountdown(")
);

write(failed ? `\n${failed} FAILED` : "\nall passed");
process.exit(failed ? 1 : 0);
