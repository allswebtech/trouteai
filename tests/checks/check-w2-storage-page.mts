// The storage settings page (/dashboard/settings/general) shows an API error as text also when the
// route answers with an error object (a refused value, a signed-out session). React throws on an
// object child, and the settings error page ("Failed to load settings") replaced the whole page.
// In-process, no server. Run from the repository root:
//   sh tests/checks/run.sh check-w2-storage-page.mts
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

const { extractApiErrorMessage } = await import("../../src/shared/http/apiErrorMessage.ts");
const backups = await import("../../src/app/api/db-backups/route.ts");
const { updateSettings } = await import("../../src/lib/db/settings.ts");

// Nothing in this check may leave the process.
const outbound: string[] = [];
globalThis.fetch = (async (input: unknown) => {
  outbound.push(String((input as { url?: string })?.url ?? input));
  throw new Error("no network in this check");
}) as typeof fetch;

const renders = (value: unknown) => {
  try {
    return { html: renderToStaticMarkup(createElement("p", null, value as never)), error: "" };
  } catch (e) {
    return { html: "", error: String((e as Error)?.message || e).slice(0, 80) };
  }
};

await updateSettings({ requireLogin: false });
{
  // "Keep latest backups" takes any number in the page; the route allows 1 to 200.
  const res = await backups.PATCH(
    new Request("http://localhost/api/db-backups", {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ keepLatest: 500, retentionDays: 0 }),
    }) as never
  );
  const body = (await res.json()) as { error?: unknown };
  const asIs = renders(body.error);
  check(
    "a refused backup retention answers 400 with an error object, which React cannot render",
    res.status === 400 && typeof body.error === "object" && !!asIs.error,
    `${res.status}; render: ${asIs.error || asIs.html}`
  );
  const text = extractApiErrorMessage(body, "fallback");
  check(
    "the helper gives its message as text",
    // The helper adds the field details of a validation error after the message.
    typeof text === "string" && text.startsWith("Invalid request") && !renders(text).error,
    text
  );
}

// Every status line of the page reads an API error through the helper.
const PAGE = "src/app/(dashboard)/dashboard/settings/components/SystemStorageTab.tsx";
const source = fs.readFileSync(PAGE, "utf8");
const RAW = [
  /\bdata\??\.error\s*(\|\||\?\?)/, // data.error || ..., data?.error || ...
  /\(data as \{ error\?: string \}\)\.error\s*\|\|/,
];
const rawLines = source
  .split("\n")
  .map((line, i) => (RAW.some((re) => re.test(line)) ? i + 1 : 0))
  .filter(Boolean);
check(
  "SystemStorageTab.tsx: no API error value shown as it is",
  rawLines.length === 0 && source.includes("extractApiErrorMessage"),
  rawLines.length ? `lines ${rawLines.join(", ")}` : ""
);

check("no request left the process", outbound.length === 0, outbound.join(", "));

write(failed ? `\n${failed} FAILED` : "\nall passed");
process.exit(failed ? 1 : 0);
