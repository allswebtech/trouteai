// Provider stats page (/dashboard/provider-stats), "Combo metrics": the "Avg total" column shows the
// average time of a combo's requests. GET /api/provider-stats sends it as avgLatencyMs. The page's
// own block and its format helpers are read from the file, compiled with esbuild and rendered with
// the real answer of the route, in-process. No server.
// Run from the repository root:
//   sh tests/checks/run.sh check-w2-combo-stats.mts
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { createElement, Fragment, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { transformSync } from "esbuild";

const dataDir = process.env.DATA_DIR;
if (!dataDir) throw new Error("DATA_DIR must be set");

const write = (line: string) => process.stdout.write(line + "\n");
for (const k of ["log", "info", "warn", "debug", "error"] as const) console[k] = () => {};
let failed = 0;
const check = (name: string, ok: boolean, detail = "") => {
  if (!ok) failed++;
  write(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`);
};

const { recordComboRequest } = await import("../../open-sse/services/comboMetrics.ts");
const statsRoute = await import("../../src/app/api/provider-stats/route.ts");

// Two requests through the combo "shop": 1 s and 2 s, so the average is 1.5 s.
recordComboRequest("shop", "openai/gpt-4o", { success: true, latencyMs: 1000 });
recordComboRequest("shop", "openai/gpt-4o", { success: true, latencyMs: 2000 });
const data = await (await statsRoute.GET(new Request("http://localhost/api/provider-stats"))).json();
const shop = data?.comboMetrics?.shop;
check(
  "the route sends the combo with its average time",
  shop?.totalRequests === 2 && shop?.avgLatencyMs === 1500,
  JSON.stringify({ totalRequests: shop?.totalRequests, avgLatencyMs: shop?.avgLatencyMs })
);

// The page's format helpers and its combo metrics block.
const PAGE = "src/app/(dashboard)/dashboard/provider-stats/page.tsx";
const source = fs.readFileSync(PAGE, "utf8");
const helpersAt = source.indexOf("function formatNumber");
const componentAt = source.indexOf("export default function ProviderStatsPage");
const blockAt = source.indexOf("{/* In-Memory Metrics */}");
const blockEnd = source.indexOf("{/* Telemetry Phase Breakdown */}");
check(
  "the page's helpers and combo block are found",
  helpersAt > 0 && componentAt > helpersAt && blockAt > componentAt && blockEnd > blockAt
);
const moduleText = `${source.slice(helpersAt, componentAt)}
export function renderCombo(h, Fragment, data, t, kit) {
  const { Card, Table, TableHeader, TableBody, TableRow, TableHead, TableCell, formatComboSuccessRate } = kit;
  return <>${source.slice(blockAt, blockEnd)}</>;
}`;
const { code } = transformSync(moduleText, {
  loader: "tsx",
  format: "esm",
  jsx: "transform",
  jsxFactory: "h",
  jsxFragment: "Fragment",
});
const moduleFile = path.join(dataDir, "combo-stats-block.mjs");
fs.writeFileSync(moduleFile, code);
const { renderCombo } = await import(pathToFileURL(moduleFile).href);

// Plain stand-ins for the page's kit parts (the card shows its title); t gives the message key.
const Box = ({ children }: { children?: ReactNode }) => createElement("div", null, children);
const Card = ({ title, children }: { title?: string; children?: ReactNode }) =>
  createElement("section", null, createElement("h2", null, title), children);
const { formatComboSuccessRate } = await import("../../src/lib/usage/providerStatsFormatters.ts");
const kit = {
  Card,
  Table: Box,
  TableHeader: Box,
  TableBody: Box,
  TableRow: Box,
  TableHead: Box,
  TableCell: Box,
  formatComboSuccessRate,
};
const t = (key: string) => key;
const html = renderToStaticMarkup(
  createElement(() => renderCombo(createElement, Fragment, data, t, kit))
);
check(
  "the combo block is shown for the combo",
  html.includes("shop") && html.includes("comboMetrics")
);
// The block is one table now (it scrolls on a phone): its "Avg total" cell shows the time.
const shown = html.split("1.5s").length - 1;
check(
  "the table shows the average time 1.5s",
  shown === 1,
  `"1.5s" ${shown} times; dashes ${html.split("—").length - 1}`
);

write(failed ? `\n${failed} FAILED` : "\nall passed");
process.exit(failed ? 1 : 0);
