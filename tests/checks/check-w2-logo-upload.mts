// Settings, Appearance (/dashboard/settings/appearance), "Upload logo" and "Upload favicon": the tab
// takes a logo file up to 500 KB and a favicon up to 50 KB and sends it as a data URL. The settings
// route takes at most 100000 characters for a logo and 50000 for a favicon (a file of about 73 KB
// and 36 KB). A file the route refuses must show an error under the button, not vanish without a
// word. The tab's own handlers are read from the file, compiled with esbuild and run against the
// real settings route, in-process. No server.
// Run from the repository root:
//   sh tests/checks/run.sh check-w2-logo-upload.mts
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { transformSync } from "esbuild";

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

// The tab's updateSetting and the onChange handlers of its two file inputs.
const TAB = "src/app/(dashboard)/dashboard/settings/components/AppearanceTab.tsx";
const source = fs.readFileSync(TAB, "utf8");
const updateAt = source.indexOf("const updateSetting = async");
const updateEnd = source.indexOf("const presetThemes", updateAt);
const handlerOf = (accept: string) => {
  const acceptAt = source.indexOf(`accept="${accept}"`);
  const start = source.indexOf("onChange={", acceptAt) + "onChange={".length;
  const end = source.lastIndexOf("}", source.indexOf('className="hidden"', acceptAt));
  return acceptAt > 0 && end > start ? source.slice(start, end) : "";
};
const logoHandler = handlerOf("image/png,image/jpeg,image/svg+xml,image/gif,image/webp");
const faviconHandler = handlerOf("image/png,image/x-icon,image/svg+xml,image/gif,image/webp");
check(
  "the tab's updateSetting and both upload handlers are found",
  updateAt > 0 && updateEnd > updateAt && logoHandler !== "" && faviconHandler !== ""
);
const moduleText = `export function make(env) {
  const { setSettings, setUploadError, t, FileReader } = env;
  ${source.slice(updateAt, updateEnd)}
  return { logo: ${logoHandler}, favicon: ${faviconHandler} };
}`;
const { code } = transformSync(moduleText, { loader: "ts", format: "esm" });
const moduleFile = path.join(process.env.DATA_DIR || os.tmpdir(), "appearance-upload.mjs");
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
  handlers[which]({ target: { files: [{ size: kb * 1024, type }] } });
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
