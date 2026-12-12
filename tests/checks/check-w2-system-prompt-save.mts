// The settings page (/dashboard/settings/general) has a "Global system prompt" switch that saves
// at once with PUT /api/settings/system-prompt. A refused save (a signed-out session, a value
// the route refuses) moved the switch and said nothing, so the owner believed it was saved.
// The page now says "Save failed" under the switch. This runs the page's own save function
// and its line under the switch, read from the page. In-process, no server.
// Run from the repository root:
//   sh tests/checks/run.sh check-w2-system-prompt-save.mts
import fs from "node:fs";
import vm from "node:vm";

const write = (line: string) => process.stdout.write(line + "\n");
for (const k of ["log", "info", "warn", "debug", "error"] as const) console[k] = () => {};
let failed = 0;
const check = (name: string, ok: boolean, detail = "") => {
  if (!ok) failed++;
  write(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`);
};

// A password is set, so a request without a session or key is refused.
process.env.INITIAL_PASSWORD = ["check", "prompt", "pass"].join("-");
// A setup or readiness probe must not reach the dashboard port of a real gateway (20017 by
// default): point it at a port that was free a moment ago.
{
  const net = await import("node:net");
  const probe = net.createServer();
  await new Promise<void>((done) => probe.listen(0, "127.0.0.1", () => done()));
  const { port } = probe.address() as { port: number };
  await new Promise<void>((done) => probe.close(() => done()));
  process.env.DASHBOARD_PORT = String(port);
  delete process.env.TROUTEAI_PORT;
}
const route = await import("../../src/app/api/settings/system-prompt/route.ts");

// Nothing in this check may leave the process.
const outbound: string[] = [];
globalThis.fetch = (async (input: unknown) => {
  outbound.push(String((input as { url?: string })?.url ?? input));
  throw new Error("no network in this check");
}) as typeof fetch;

// The body the page sends when the switch is turned on.
const res = await route.PUT(
  new Request("http://localhost/api/settings/system-prompt", {
    method: "PUT",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ enabled: true, prefixPrompt: "", suffixPrompt: "" }),
  })
);
check("a save without a session is refused (401)", res.status === 401, String(res.status));

const PAGE = "src/app/(dashboard)/dashboard/settings/components/SystemPromptTab.tsx";
const source = fs.readFileSync(PAGE, "utf8");

// The page's save function, as written in the page (plain JavaScript, no types).
const saveStart = source.indexOf("const save = ");
const saveText = source.slice(
  saveStart + "const save = ".length,
  source.lastIndexOf("};", source.indexOf("const handleFieldChange")) + 1
);
const statuses = async (answer: () => Promise<{ ok: boolean; status: number }>) => {
  const seen: string[] = [];
  const save = vm.runInNewContext(`(${saveText})`, {
    configRef: { current: { enabled: false, prefixPrompt: "", suffixPrompt: "" } },
    setConfig: () => {},
    setStatus: (s: string) => seen.push(s),
    setTimeout: () => 0,
    fetch: answer,
    JSON,
  });
  await save({ enabled: true });
  return seen.filter(Boolean);
};
let refused: string[] = [];
let saved: string[] = [];
let broken: string[] = [];
try {
  refused = await statuses(async () => ({ ok: false, status: 401 }));
  saved = await statuses(async () => ({ ok: true, status: 200 }));
  broken = await statuses(async () => {
    throw new Error("offline");
  });
} catch (e) {
  write(`could not run the save function: ${String(e)}`);
}
check("a refused save ends in the error state", refused.includes("error"), refused.join(","));
check("an accepted save ends in the saved state", saved.includes("saved"), saved.join(","));
check("a save that cannot reach the server ends in the error state", broken.includes("error"));

// The words beside the switch, as written in the page: each `{status === "<state>" && (...)}`
// block and the message it shows.
const shownFor = new Map<string, string>();
for (const m of source.matchAll(/\{status === "(\w+)" && \(([\s\S]*?)\n\s*\)\}/g)) {
  const key = /\bt\("(\w+)"\)/.exec(m[2])?.[1];
  if (key && !shownFor.has(m[1])) shownFor.set(m[1], `[${key}]`);
}
const line = (status: string) => shownFor.get(status);
check("the switch says saved after a save", line("saved") === "[saved]", String(line("saved")));
check(
  "the switch says the save failed after a refused save",
  typeof line("error") === "string" && line("error") !== "[saved]",
  String(line("error"))
);
check("the switch says nothing before a save", line("") === undefined, String(line("")));

check("no request left the process", outbound.length === 0, outbound.join(", "));

write(failed ? `\n${failed} FAILED` : "\nall passed");
process.exit(failed ? 1 : 0);
