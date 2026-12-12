// Logs, Timeline (/dashboard/logs/timeline): the server render and the browser's first render
// must give the same markup, or React throws "Hydration failed" and the page is drawn again.
// The axis labels are local times, so a server and a browser in different time zones differ
// unless nothing time-zone dependent is drawn before the page reads its clock. This renders the
// real component as the server does (no effects run) in two time zones and compares the markup.
// In-process, no server. Run from the repository root:
//   sh tests/checks/run.sh check-ui-shell-timeline-hydration.mts
import { createElement } from "react";
import { renderToString } from "react-dom/server";
import { NextIntlClientProvider } from "next-intl";
import fs from "node:fs";

const write = (line: string) => process.stdout.write(line + "\n");
for (const k of ["log", "info", "warn", "debug", "error"] as const) console[k] = () => {};
let failed = 0;
const check = (name: string, ok: boolean, detail = "") => {
  if (!ok) failed++;
  write(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`);
};

const messages = JSON.parse(fs.readFileSync("src/i18n/messages/en.json", "utf8"));
const { default: RequestTimeline } = await import("../../src/shared/components/RequestTimeline.tsx");
// The App Router's contexts, as a page has them (the component reads useRouter).
const { AppRouterContext } = await import("next/dist/shared/lib/app-router-context.shared-runtime.js");
const { PathnameContext, SearchParamsContext } = await import(
  "next/dist/shared/lib/hooks-client-context.shared-runtime.js"
);
const router = { push() {}, replace() {}, refresh() {}, back() {}, forward() {}, prefetch() {} };

const render = (tz: string) => {
  process.env.TZ = tz;
  try {
    return renderToString(
      createElement(
        NextIntlClientProvider,
        { locale: "en", messages, timeZone: "UTC", onError: () => {} },
        createElement(
          AppRouterContext.Provider,
          { value: router },
          createElement(
            PathnameContext.Provider,
            { value: "/dashboard/logs/timeline" },
            createElement(
              SearchParamsContext.Provider,
              { value: new URLSearchParams() },
              createElement(RequestTimeline, { initialSelectedId: null })
            )
          )
        )
      )
    );
  } catch (e) {
    return `render failed: ${String((e as Error)?.message || e).slice(0, 160)}`;
  }
};

const utc = render("UTC");
const india = render("Asia/Kolkata");
const ny = render("America/New_York");
check("the timeline renders on the server", !utc.startsWith("render failed") && utc.length > 200, utc.slice(0, 160));
check("UTC and Asia/Kolkata give the same first markup", utc === india);
check("UTC and America/New_York give the same first markup", utc === ny);

write(failed ? `\n${failed} FAILED` : "\nall passed");
process.exit(failed ? 1 : 0);
