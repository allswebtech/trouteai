// POST /api/cli-tools/guide-settings/<tool> saves the config of Continue, OpenCode or Hermes. A
// save without a keyId makes a new API key for it. An unknown tool id, also one that is a name of
// Object.prototype ("constructor", "toString"), is answered 400 and leaves no new key behind;
// before, the key was made first and "constructor" ended in an unhandled error. A known tool still
// writes its file and gets its key. In-process, a throwaway HOME and database, no network.
//   sh tests/checks/run.sh check-guide-settings-tool-id.mts
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

for (const level of ["log", "info", "debug", "warn", "error"] as const) console[level] = () => {};
const home = fs.mkdtempSync(path.join(os.tmpdir(), "guide-home-"));
process.env.HOME = home;
process.env.USERPROFILE = home;
process.env.JWT_SECRET ||= "fake-check-jwt-secret-" + "000000000000000000000000";
// Without it a new key cannot be stored and the route falls back to a key that is not saved.
process.env.API_KEY_SECRET = "made-up-" + "guide-check-secret-" + randomUUID();

const route = await import("../../src/app/api/cli-tools/guide-settings/[toolId]/route.ts");
const { getApiKeysCount } = await import("../../src/lib/db/apiKeys.ts");
const { signDashboardSession } = await import("../../src/server/auth/dashboardSession.ts");
const { updateSettings } = await import("../../src/lib/db/settings.ts");

let failed = 0;
const check = (name: string, ok: boolean, detail = "") => {
  if (!ok) failed++;
  process.stdout.write(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}\n`);
};

await updateSettings({ requireLogin: true });
const cookie = `auth_token=${await signDashboardSession()}`;

async function save(toolId: string) {
  const request = new Request(`http://localhost/api/cli-tools/guide-settings/${toolId}`, {
    method: "POST",
    headers: { "content-type": "application/json", cookie },
    body: JSON.stringify({ baseUrl: "http://localhost:20017/v1", model: "some-model" }),
  });
  try {
    const res = await route.POST(request, { params: Promise.resolve({ toolId }) });
    return { status: res.status, text: await res.text() };
  } catch (error) {
    return { status: -1, text: String(error) };
  }
}

for (const toolId of ["no-such-tool", "constructor", "toString", "__proto__"]) {
  const before = getApiKeysCount();
  const res = await save(toolId);
  check(`unknown tool "${toolId}" is answered 400`, res.status === 400, `${res.status} ${res.text.slice(0, 100)}`);
  check(`unknown tool "${toolId}" makes no key`, getApiKeysCount() === before, `${before} -> ${getApiKeysCount()}`);
}

{
  const before = getApiKeysCount();
  const res = await save("continue");
  const file = path.join(home, ".continue", "config.json");
  check("a known tool (continue) is saved", res.status === 200, `${res.status} ${res.text.slice(0, 100)}`);
  check("its config file is written", fs.existsSync(file));
  check("and it gets its new key", getApiKeysCount() === before + 1, `${before} -> ${getApiKeysCount()}`);
}

fs.rmSync(home, { recursive: true, force: true });
process.exit(failed ? 1 : 0);
