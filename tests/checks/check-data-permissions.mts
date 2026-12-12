// The data folder holds the accounts' tokens (the database), the logs and the backups: the
// folder is 0700 and every file in it 0600, also when the folder existed with wider modes.
// A throwaway data folder (run.sh gives one); in-process, fetch replaced, no network.
//   DATA_DIR=$(mktemp -d) npx tsx --tsconfig tsconfig.json tests/checks/check-data-permissions.mts
import fs from "node:fs";
import path from "node:path";

const write = (line: string) => process.stdout.write(line + "\n");
for (const k of ["log", "info", "warn", "debug", "error"] as const) console[k] = () => {};
let failed = 0;
const check = (name: string, ok: boolean, detail = "") => {
  if (!ok) failed++;
  write(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`);
};

const dataDir = process.env.DATA_DIR || "";
if (!dataDir || process.platform === "win32") {
  write(
    process.platform === "win32"
      ? "PASS  Windows: modes are left to Windows"
      : "FAIL  DATA_DIR is not set"
  );
  process.exit(dataDir || process.platform === "win32" ? 0 : 1);
}
// An existing folder with the common wide modes, and the process's usual umask.
fs.mkdirSync(dataDir, { recursive: true });
fs.chmodSync(dataDir, 0o755);
process.umask(0o022);

const { createProviderConnection } = await import("../../src/lib/db/providers.ts");
const { POST: messagesPost } = await import("../../src/app/api/v1/messages/route.ts");
const { createApiKey } = await import("../../src/lib/db/apiKeys.ts");
const { backupDbFile } = await import("../../src/lib/db/backup.ts").catch(() => ({
  backupDbFile: null as any,
}));

// Set after the imports: proxyFetch.ts replaces globalThis.fetch when it loads, so a fake set
// before them is lost and the request goes to the real provider.
let upstreamCalls = 0;
const fakeFetch = (async (input: unknown, init: { body?: string } = {}) => {
  upstreamCalls++;
  const body = JSON.parse(String(init.body || "{}"));
  return new Response(
    JSON.stringify({
      id: "msg_fake_p",
      type: "message",
      role: "assistant",
      model: body.model,
      content: [{ type: "text", text: "OK" }],
      stop_reason: "end_turn",
      stop_sequence: null,
      usage: { input_tokens: 3, output_tokens: 1 },
    }),
    { headers: { "content-type": "application/json" } }
  );
}) as never;
globalThis.fetch = fakeFetch;

await createProviderConnection({
  provider: "anthropic",
  authType: "apikey",
  name: "p",
  apiKey: "sk-ant-api03-fake-perm",
  isActive: true,
});
// The route checks the client's key itself (an in-process call has no authz proxy in front).
process.env.API_KEY_SECRET ||= "fake-check-secret-0000000000000000";
const clientKey = ((await createApiKey("check client", "check-machine")) as { key: string }).key;
const res = await messagesPost(
  new Request("http://localhost/v1/messages", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "anthropic-version": "2023-06-01",
      authorization: `Bearer ${clientKey}`,
    },
    body: JSON.stringify({
      model: "anthropic/claude-opus-5-5",
      max_tokens: 8,
      messages: [{ role: "user", content: "hi" }],
    }),
  }),
  {}
);
await res.text();
check(
  "the chat was answered by the stand-in, not a real provider",
  upstreamCalls > 0 && res.status === 200,
  `${res.status}, ${upstreamCalls} calls`
);
if (typeof backupDbFile === "function") {
  try {
    await backupDbFile("check");
  } catch {
    // a backup is optional here
  }
}
// give the asynchronous log writers a moment
await new Promise((r) => setTimeout(r, 500));

const wide: string[] = [];
const seen: string[] = [];
const walk = (dir: string) => {
  for (const name of fs.readdirSync(dir)) {
    const full = path.join(dir, name);
    const st = fs.lstatSync(full);
    const mode = st.mode & 0o777;
    const rel = path.relative(dataDir, full);
    seen.push(`${rel} ${mode.toString(8)}`);
    if (st.isDirectory()) {
      if (mode & 0o077) wide.push(`${rel}/ ${mode.toString(8)}`);
      walk(full);
    } else if (st.isFile() && mode & 0o077) {
      wide.push(`${rel} ${mode.toString(8)}`);
    }
  }
};
walk(dataDir);
write(`INFO  files: ${seen.join(", ")}`);
const top = fs.statSync(dataDir).mode & 0o777;
check("the existing data folder is made 0700", top === 0o700, top.toString(8));
check(
  "the database is there",
  seen.some((s) => /\.(sqlite|db)\b/.test(s)),
  seen.join(",")
);
check("every file and folder in it is for the owner only", wide.length === 0, wide.join(", "));

write(failed ? `\n${failed} FAILED` : "\nall passed");
process.exit(failed ? 1 : 0);
