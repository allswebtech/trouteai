// The year heatmap on the analytics and costs pages (the kit calendar) puts each month name over
// the week columns whose first day is in that month. The day keys are local dates ("YYYY-MM-DD"),
// so the month of a column must come from the date key itself: read as a moment and shown in
// local time, a week that starts on the 1st counts in the month before west of UTC, and the month
// name moves one column right. A month that holds only one column gets no name (no room).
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

// The labels as the page shows them: [name, first column] from the month row of the calendar
// head (a named cell spans its weeks; the first cell is the weekday column).
function renderedLabels(timeZone: string): Array<[string, number]> {
  const html = renderToStaticMarkup(
    createElement(
      NextIntlClientProvider,
      { locale: "en", messages, timeZone },
      createElement(ActivityHeatmap, { activityMap: {} })
    )
  );
  const head = html.match(/<thead><tr>([\s\S]*?)<\/tr><\/thead>/)?.[1] ?? "";
  const cells = [...head.matchAll(/<(th|td)([^>]*)>([^<]*)<\/\1>/g)].slice(1);
  const out: Array<[string, number]> = [];
  let column = 0;
  for (const [, tag, attrs, text] of cells) {
    const span = Number(attrs.match(/colSpan="(\d+)"/i)?.[1] ?? 1);
    if (tag === "th" && text) out.push([text, column]);
    column += span;
  }
  return out;
}

// The columns the labels belong to, from local dates only: 365 days up to today, weeks from
// Sunday, a column's month is the month of its first day, a month needs two columns for a name.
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
  const first = new RealDate(today.getFullYear(), today.getMonth(), today.getDate() - 364);
  const lead = first.getDay();
  const weeks = Math.ceil((lead + 365) / 7);
  const runs: Array<{ month: number; year: number; start: number; span: number }> = [];
  for (let week = 0; week < weeks; week++) {
    const d = new RealDate(first);
    d.setDate(d.getDate() + Math.max(0, week * 7 - lead));
    const run = runs[runs.length - 1];
    if (run && run.month === d.getMonth() && run.year === d.getFullYear()) run.span++;
    else runs.push({ month: d.getMonth(), year: d.getFullYear(), start: week, span: 1 });
  }
  return runs.filter((r) => r.span > 1).map((r) => [names[r.month], r.start]);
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
