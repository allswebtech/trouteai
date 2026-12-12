// The look is one block of tokens in globals.css. Static, no server:
//  - no raw palette colour or white card in the dashboard pages and the shared components, outside
//    the allow list (always-dark consoles, tooltips, provider dots and logos, avatars, charts);
//  - globals.css has exactly one pointer: coarse block (the press rule of 44 px);
//  - every token of the design is defined in :root, and in .dark where the dark value differs.
//
//   npx tsx --tsconfig tsconfig.json tests/checks/check-easy-tokens.mts
import fs from "node:fs";
import path from "node:path";

let failed = 0;
const check = (name: string, ok: boolean, detail = "") => {
  if (!ok) failed++;
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`);
};

const css = fs.readFileSync("src/app/globals.css", "utf8");

// ── the one touch block ──
const coarse = css.match(/@media \(pointer: coarse\)/g) ?? [];
check(
  "globals.css has exactly one pointer: coarse block",
  coarse.length === 1,
  String(coarse.length)
);

// ── the tokens ──
const rootBlock = css.slice(css.indexOf(":root {"), css.indexOf(".dark {"));
const darkBlock = css.slice(css.indexOf(".dark {"), css.indexOf("/* Legacy variable names"));
const BOTH = [
  "--color-bg",
  "--color-bg-primary",
  "--color-surface",
  "--color-card",
  "--color-sidebar",
  "--surface-2",
  "--color-bg-alt",
  "--color-bg-subtle",
  "--color-border",
  "--color-border-strong",
  "--color-text-main",
  "--color-text-primary",
  "--color-text-2",
  "--color-text-muted",
  "--color-primary",
  "--color-accent",
  "--color-primary-hover",
  "--color-accent-hover",
  "--color-primary-text",
  "--color-on-primary",
  "--color-primary-soft",
  "--color-accent-light",
  "--color-success-soft",
  "--color-success-text",
  "--color-warning-soft",
  "--color-warning-text",
  "--color-error-soft",
  "--color-error-text",
  "--color-info-soft",
  "--color-info-text",
  "--color-console-bg",
  "--color-console-line",
  "--overlay",
  "--shadow-1",
  "--shadow-2",
  "--shadow-knob",
  "--mesh-a",
  "--mesh-b",
  "--table-row-hover",
  "--table-cell-border",
];
const ROOT_ONLY = [
  "--color-success",
  "--color-warning",
  "--color-error",
  "--color-info",
  "--color-console-text",
  "--warm",
  "--radius-sm",
  "--radius-control",
  "--radius",
  "--radius-modal",
  "--tap",
  "--tick",
  "--ease",
  "--focus-ring",
  "--font-sans",
  "--font-mono",
  "--table-row-selected",
  "--shadow-soft",
  "--shadow-warm",
  "--shadow-elevated",
];
const has = (block: string, token: string) => new RegExp(`\\s${token}\\s*:`).test(block);
const noRoot = [...BOTH, ...ROOT_ONLY].filter((token) => !has(rootBlock, token));
check("every token of the design is in :root", noRoot.length === 0, noRoot.join(" "));
const noDark = BOTH.filter((token) => !has(darkBlock, token));
// the dark value equals the light one for these
const SAME_IN_DARK = new Set(["--shadow-1x"]);
check(
  "every token that differs in dark is in .dark",
  noDark.filter((token) => !SAME_IN_DARK.has(token)).length === 0,
  noDark.join(" ")
);
check(
  "the accent is indigo",
  /--color-primary:\s*#4f46e5/.test(rootBlock) && /--color-primary:\s*#818cf8/.test(darkBlock)
);
check("breakpoint wide is 900 px", /--breakpoint-wide:\s*900px/.test(css));
check(
  "the card rule is there",
  /\.bg-surface\.rounded-card\.border\s*\{[^}]*border-color:\s*transparent[^}]*box-shadow:\s*var\(--shadow-1\)/s.test(
    css
  )
);
check(
  "the dead rules are gone",
  !/--color-fd-|traffic-light|bg-hero-gradient|bg-vibrancy|animate-border-glow|ant-table/.test(css)
);

// ── no raw palette colour in the pages and the shared components ──
const ALLOW: Record<string, string> = {
  "src/shared/components/Tooltip.tsx": "always-dark tooltip",
  "src/shared/components/InfoTooltip.tsx": "always-dark tooltip",
  "src/shared/components/ConsoleLogViewer.tsx": "always-dark console",
  "src/shared/components/ProxyLogger.tsx": "log level chips",
  "src/shared/components/Toggle.tsx": "switch knob",
  "src/app/(dashboard)/dashboard/playground/components/MarkdownMessage.tsx":
    "always-dark code block",
  "src/app/(dashboard)/dashboard/providers/page.tsx": "provider kind dots",
  "src/app/(dashboard)/dashboard/providers/components/ProviderCard.tsx": "provider kind dots",
  "src/app/(dashboard)/dashboard/providers/components/ProviderSummaryCard.tsx":
    "provider kind dots",
  "src/app/(dashboard)/dashboard/settings/components/MfaSection.tsx":
    "QR code: a scanner needs dark modules on white in both themes",
};
const RAW = /(?<![\w-])(?:bg|text|border|from|to)-(?:blue|indigo|sky|zinc|gray|slate|neutral)-\d+/;
const WHITE_CARD = /(?<![\w:-])bg-white(?![\w/-])/;
const roots = ["src/app/(dashboard)", "src/shared/components"];
const files: string[] = [];
const walk = (dir: string) => {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) walk(full);
    else if (/\.(tsx|ts)$/.test(entry.name)) files.push(full);
  }
};
roots.forEach(walk);
const offenders: string[] = [];
for (const file of files) {
  if (ALLOW[file]) continue;
  const lines = fs.readFileSync(file, "utf8").split("\n");
  lines.forEach((line, index) => {
    if (line.includes("always-dark")) return;
    const knob = /rounded-full/.test(line);
    if (RAW.test(line) || (WHITE_CARD.test(line) && !knob)) offenders.push(`${file}:${index + 1}`);
  });
}
check(
  "no raw palette colour or white card outside the allow list",
  offenders.length === 0,
  offenders.slice(0, 6).join(" ")
);

process.exit(failed ? 1 : 0);
