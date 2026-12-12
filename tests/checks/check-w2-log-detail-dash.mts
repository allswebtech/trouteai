// The request log detail shows a dash where a value is missing. JSX does not read a backslash-u
// escape in plain text, so a dash written that way shows as six characters. This renders the
// detail panel (the content of the side sheet) of a request that went through no combo and reads
// the Combo cell. In-process, no server.
// Run from the repository root:
//   sh tests/checks/run.sh check-w2-log-detail-dash.mts
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { NextIntlClientProvider } from "next-intl";

import messages from "../../src/i18n/messages/en.json" with { type: "json" };

const write = (line: string) => process.stdout.write(line + "\n");
for (const k of ["log", "info", "warn", "debug", "error"] as const) console[k] = () => {};
let failed = 0;
const check = (name: string, ok: boolean, detail = "") => {
  if (!ok) failed++;
  write(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`);
};

// The panel the sheet shows: the sheet itself renders into a portal, which has no markup here.
const { RequestLoggerDetailPanel } =
  await import("../../src/shared/components/RequestLoggerDetail.tsx");

const log = {
  id: "log-1",
  status: 200,
  method: "POST",
  path: "/v1/chat/completions",
  provider: "openai",
  model: "example-model",
  timestamp: new Date(Date.UTC(2026, 0, 2, 3, 4, 5)).toISOString(),
  duration: 1200,
  tokens: { in: 10, out: 20 },
};

const render = (entry: Record<string, unknown>) =>
  renderToStaticMarkup(
    createElement(
      NextIntlClientProvider,
      { locale: "en", messages, timeZone: "UTC" },
      createElement(RequestLoggerDetailPanel, {
        log: entry,
        detail: null,
        loading: false,
        debugEnabled: false,
        onClose: () => {},
        onCopy: async () => true,
      })
    )
  );

const comboCell = (html: string) => {
  const label = `>${messages.requestLogger.detail.combo}</div>`;
  const at = html.indexOf(label);
  // The cell ends where the next metadata cell would start, or at the end of the grid.
  return at < 0
    ? ""
    : html.slice(at + label.length, at + label.length + 400).split("</div></div>")[0];
};

const plain = render(log);
const cell = comboCell(plain);
check("the detail renders with its Combo cell", cell !== "", cell === "" ? "no Combo label" : "");
check(
  "a request without a combo shows a dash in the Combo cell",
  cell.includes(">—</div>") || cell.endsWith(">—"),
  cell.includes("—") ? "" : cell.slice(0, 80)
);
check("no escape text shows on the page", !plain.includes("\\u2014"));

const withCombo = render({ ...log, comboName: "shop-combo" });
check("a request with a combo still shows its name", comboCell(withCombo).includes("shop-combo"));

if (failed > 0) process.exitCode = 1;
