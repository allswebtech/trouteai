// The year heatmap on the analytics and costs pages puts each month name over the first week
// column that holds a day of that month. The day keys are local dates ("YYYY-MM-DD"), so the
// month of a column must be read as a local date too: read as UTC midnight, a week that starts
// on the 1st counts in the month before west of UTC, and the month name moves one column right.
// In-process, no server; "today" is held at 6 Dec 2026 noon, a year in which 1 Feb, 1 Mar and
// 1 Nov 2026 each start a week column (Sunday).
// Run from the repository root:
//   sh tests/checks/run.sh check-w2-heatmap-months.mts
import fs from "node:fs";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";

const write = (line: string) => process.stdout.write(line + "\n");
for (const k of ["log", "info", "warn", "debug", "error"] as const) console[k] = () => {};
let failed = 0;
const check = (name: string, ok: boolean, detail = "") => {
  if (!ok) failed++;
  write(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`);
};

const RealDate = Date;
let fixedNow = 0;
class FixedDate extends RealDate {
  constructor(...args: unknown[]) {
    if (args.length === 0) super(fixedNow);
    else super(...(args as [number]));
  }
  static now() {
    return fixedNow;
  }
}
globalThis.Date = FixedDate as DateConstructor;

const { NextIntlClientProvider } = await import("next-intl");
const { ActivityHeatmap } = await import("../../src/shared/components/analytics/charts.tsx");
const messages = JSON.parse(fs.readFileSync("src/i18n/messages/en.json", "utf8"));

// The labels as the page shows them: [name, column] from "left: <13 * column>px".
function renderedLabels(timeZone: string): Array<[string, number]> {
  const html = renderToStaticMarkup(
    createElement(
      NextIntlClientProvider,
      { locale: "en", messages, timeZone },
      createElement(ActivityHeatmap, { activityMap: {} })
    )
  );
  const out: Array<[string, number]> = [];
  const re = /left:(\d+)px[^>]*>([^<]+)<\/span>/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(html))) out.push([m[2], Number(m[1]) / 13]);
  return out;
}

// The columns the labels belong to, from local dates only: the first column whose first day
// is in a new month.
function expectedLabels(): Array<[string, number]> {
  const names = [
    "Jan",
    "Feb",
    "Mar",
    "Apr",
    "May",
    "Jun",
    "Jul",
    "Aug",
    "Sep",
    "Oct",
    "Nov",
    "Dec",
  ];
  const today = new RealDate(fixedNow);
  const first = new RealDate(today);
  first.setDate(first.getDate() - 364);
  const out: Array<[string, number]> = [];
  let last = -1;
  for (let i = 0; i <= 364; i++) {
    const d = new RealDate(first);
    d.setDate(d.getDate() + i);
    const slot = first.getDay() + i;
    if (slot % 7 !== 0 && i !== 0) continue;
    if (d.getMonth() !== last) {
      out.push([names[d.getMonth()], Math.floor(slot / 7)]);
      last = d.getMonth();
    }
  }
  return out;
}

for (const timeZone of ["America/New_York", "UTC", "Asia/Tokyo"]) {
  process.env.TZ = timeZone;
  fixedNow = new RealDate(2026, 11, 6, 12, 0, 0).getTime();
  const got = renderedLabels(timeZone);
  const want = expectedLabels();
  const at = (labels: Array<[string, number]>, name: string) =>
    labels.find(([n]) => n === name)?.[1];
  check(
    `${timeZone}: the heatmap shows 12 or 13 month names`,
    got.length >= 12 && got.length <= 13,
    `${got.length}`
  );
  for (const name of ["Feb", "Mar", "Nov"]) {
    check(
      `${timeZone}: ${name} stands over the week that starts on 1 ${name}`,
      at(got, name) === at(want, name),
      `column ${at(got, name)}, expected ${at(want, name)}`
    );
  }
  check(
    `${timeZone}: every month name is over its first week`,
    JSON.stringify(got) === JSON.stringify(want),
    JSON.stringify(got.filter((g, i) => JSON.stringify(g) !== JSON.stringify(want[i])))
  );
}

process.exit(failed ? 1 : 0);
