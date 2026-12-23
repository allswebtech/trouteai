// Settings, Appearance (/dashboard/settings/appearance), "Upload logo" and "Upload favicon": the
// kit file trigger takes a logo file up to 500 KB and a favicon up to 50 KB, and the tab sends it
// as a data URL (readImageSetting). The settings
// route takes at most 100000 characters for a logo and 50000 for a favicon (a file of about 73 KB
// and 36 KB). A file the route refuses must show an error under the button, not vanish without a
// word. The tab's own handlers are read from the file, compiled with esbuild and run against the
// real settings route, in-process. No server.
// Run from the repository root:
//   sh tests/checks/run.sh check-ui-pages-upload-refused.mts
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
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
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

const { updateSettings, getSettings } = await import("../../src/lib/db/settings.ts");
const settingsRoute = await import("../../src/app/api/settings/route.ts");
await updateSettings({ requireLogin: false });

// The tab's updateSetting and readImageSetting, and the setting key each file trigger saves.
const TAB = "src/app/(dashboard)/dashboard/settings/components/AppearanceTab.tsx";
const source = fs.readFileSync(TAB, "utf8");
const updateAt = source.indexOf("const updateSetting = async");
const readAt = source.indexOf("const readImageSetting = ", updateAt);
const readEnd = source.indexOf("\n  };\n", readAt) + "\n  };\n".length;
check(
  "the tab's updateSetting and readImageSetting are found",
  updateAt > 0 && readAt > updateAt && readEnd > readAt
);
check(
  "the logo trigger saves customLogoBase64 and the favicon trigger customFaviconBase64",
  source.includes('readImageSetting("logo", "customLogoBase64", file)') &&
    source.includes('readImageSetting("favicon", "customFaviconBase64", file)')
);
const moduleText = `export function make(env) {
  const { setSettings, setUploadError, t, FileReader } = env;
  ${source.slice(updateAt, readEnd)}
  return {
    logo: (file) => readImageSetting("logo", "customLogoBase64", file),
    favicon: (file) => readImageSetting("favicon", "customFaviconBase64", file),
  };
}`;
const { code } = transformSync(moduleText, { loader: "ts", format: "esm" });
const moduleFile = path.join(dataDir, "appearance-upload-refused.mjs");
fs.writeFileSync(moduleFile, code);
const { make } = await import(pathToFileURL(moduleFile).href);

// The page's fetch, answered by the real route; every answer status is kept.
const statuses: number[] = [];
globalThis.fetch = (async (input: string, init?: RequestInit) => {
  if (input !== "/api/settings" || init?.method !== "PATCH")
    throw new Error(`unexpected fetch ${init?.method} ${input}`);
  const res = await settingsRoute.PATCH(new Request(`http://localhost${input}`, init));
  statuses.push(res.status);
  return res;
}) as typeof fetch;

// A browser FileReader stand-in: a data URL of a file of the given size, as readAsDataURL makes it.
const pending: Promise<unknown>[] = [];
class StandInReader {
  onload: ((event: { target: { result: string } }) => unknown) | null = null;
  onerror: (() => unknown) | null = null;
  readAsDataURL(file: { size: number; type: string }) {
    const result = `data:${file.type};base64,` + Buffer.alloc(file.size, 7).toString("base64");
    pending.push(Promise.resolve().then(() => this.onload?.({ target: { result } })));
  }
}

const uploadErrors: Array<{ target: string; message: string } | null> = [];
const handlers = make({
  setSettings: () => {},
  setUploadError: (value: { target: string; message: string } | null) => uploadErrors.push(value),
  t: (key: string) => key,
  FileReader: StandInReader,
});
const upload = async (which: "logo" | "favicon", kb: number, type: string) => {
  statuses.length = 0;
  uploadErrors.length = 0;
  pending.length = 0;
  handlers[which]({ size: kb * 1024, type });
  await Promise.all(pending);
  await wait(300);
  return { statuses: [...statuses], shown: uploadErrors.at(-1) ?? null };
};

const small = await upload("logo", 30, "image/png");
const stored = String((await getSettings()).customLogoBase64 ?? "");
check(
  "a 30 KB logo is saved, and no error is shown",
  small.statuses.join(",") === "200" && stored.startsWith("data:image/png") && small.shown === null,
  JSON.stringify(small)
);

const big = await upload("logo", 80, "image/png");
check(
  "an 80 KB logo the route refuses shows an error under the logo button",
  big.statuses.join(",") === "400" && big.shown?.target === "logo" && Boolean(big.shown?.message),
  JSON.stringify(big)
);

const icon = await upload("favicon", 40, "image/x-icon");
check(
  "a 40 KB favicon the route refuses shows an error under the favicon button",
  icon.statuses.join(",") === "400" &&
    icon.shown?.target === "favicon" &&
    Boolean(icon.shown?.message),
  JSON.stringify(icon)
);

write(failed ? `\n${failed} FAILED` : "\nall passed");
process.exit(failed ? 1 : 0);
