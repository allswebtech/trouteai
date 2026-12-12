// Library and database fixes of the 1.2.0 merge, in-process, no server, no network:
// - the listener pid lookup the local Headroom proxy uses (each system tool's output shape,
//   a port that only shares a suffix, empty and malformed output, a real listener);
// - the API key caches, the unknown-key cache and the model permission answers are one set of
//   maps on globalThis, so a clear by one copy of the module empties what another copy reads;
// - a bulk-imported proxy without a type is an HTTP proxy, and an update without a type or a
//   status keeps the stored ones;
// - a database settings update names only the fields it changes;
// - a continuation lookup reads a call log without the removed video column;
// - the declared input modalities come from the model's own declaration only;
// - the error type of a failed call to another service;
// - plugin activation reads plugin.json again (a hook newer than the stored snapshot registers),
//   and a broken, other-name or escaping plugin.json leaves the stored snapshot in charge.
// Run from the repository root:
//   sh tests/checks/run.sh check-g-lib-pass3.mts
import { createServer } from "node:net";
import { execFileSync } from "node:child_process";

const write = (line: string) => process.stdout.write(line + "\n");
for (const k of ["log", "info", "warn", "debug"] as const) console[k] = () => {};
let failed = 0;
const check = (name: string, ok: boolean, detail = "") => {
  if (!ok) failed++;
  write(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`);
};

// ── Listener pid lookup ─────────────────────────────────────────────────────
const probe = await import("../../src/lib/services/portProbe.ts");
check("lsof: the first pid line", probe.parseLsofPid("\n 4242\n4343\n") === 4242);
check("lsof: empty output is no pid", probe.parseLsofPid("") === null);
check("lsof: text is no pid", probe.parseLsofPid("lsof: no such option\n") === null);
check(
  "ss: the pid in the process column",
  probe.parseSsPid(
    'LISTEN 0 511 127.0.0.1:20017 0.0.0.0:* users:(("node",pid=596922,fd=18))\n'
  ) === 596922
);
check("ss: a header only is no pid", probe.parseSsPid("State Recv-Q Send-Q\n") === null);
const linux = [
  "Proto Recv-Q Send-Q Local Address Foreign Address State PID/Program name",
  "tcp 0 0 127.0.0.1:120017 0.0.0.0:* LISTEN 111/other",
  "tcp 0 0 10.0.0.2:5555 10.0.0.9:20017 ESTABLISHED 222/client",
  "tcp 0 0 127.0.0.1:20017 0.0.0.0:* LISTEN 596922/node",
].join("\n");
check("netstat (Linux): the listener on the port", probe.parseNetstatPid(linux, 20017) === 596922);
check(
  "netstat (Linux): a port that only shares a suffix is not it",
  probe.parseNetstatPid("tcp 0 0 127.0.0.1:120017 0.0.0.0:* LISTEN 111/other", 20017) === null
);
check(
  "netstat (macOS): the pid in the process column",
  probe.parseNetstatPid(
    "tcp4 0 0 127.0.0.1.20017 *.* LISTEN 131072 131072 node:596922 0 0x0100 0x00000006",
    20017
  ) === 596922
);
const windows = [
  "  Proto  Local Address          Foreign Address        State           PID",
  "  TCP    0.0.0.0:120017         0.0.0.0:0              LISTENING       1",
  "  TCP    10.0.0.2:5555          10.0.0.9:20017         ESTABLISHED     2",
  "  UDP    0.0.0.0:20017          *:*                                    3",
  "  TCP    [::]:20017             [::]:0                 LISTENING       12345",
].join("\r\n");
check("netstat (Windows): the LISTENING row", probe.parseWindowsNetstatPid(windows, 20017) === 12345);
check(
  "netstat (Windows): a Linux row is never read as one",
  probe.parseWindowsNetstatPid(linux, 20017) === null
);
check("no time left: no probe runs", (await probe.resolvePortPid(1, 0)) === null);

const hasTool = (name: string) => {
  try {
    execFileSync("sh", ["-c", 'command -v "$TOOL"'], { env: { ...process.env, TOOL: name } });
    return true;
  } catch {
    return false;
  }
};
if (hasTool("lsof") || hasTool("ss")) {
  const server = createServer();
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  const port = typeof address === "object" && address ? address.port : 0;
  const pid = await probe.resolvePortPid(port);
  check("a real listener: this process's pid", pid === process.pid, String(pid));
  await new Promise<void>((resolve) => server.close(() => resolve()));
  check("a closed port: no pid", (await probe.resolvePortPid(port)) === null);
} else {
  write("note  neither lsof nor ss on this host: the real-listener cases are not run");
}

// ── API key caches on globalThis ────────────────────────────────────────────
const keysA = await import("../../src/lib/db/apiKeys.ts?copy=a");
const keysB = await import("../../src/lib/db/apiKeys.ts?copy=b");
const permission = await import("../../src/lib/db/apiKeys/modelPermissionCache.ts?copy=c");
const caches = (globalThis as { __trouteaiApiKeyCaches?: Record<string, Map<string, unknown>> })
  .__trouteaiApiKeyCaches;
check(
  "the unknown-key and model permission caches are on globalThis",
  caches?.unknown instanceof Map && caches?.modelPermission instanceof Map
);
permission.setCachedModelPermission("k", true, Date.now(), 1);
check(
  "a model permission answer of one copy is in the shared map",
  caches?.modelPermission.size === 1 && permission.getCachedModelPermission("k", Date.now(), 1)
);
caches?.unknown.set("bad", Date.now());
caches?.metadata.set("k", { value: {}, timestamp: Date.now() });
keysA.clearApiKeyCaches();
check(
  "a clear by one copy empties the unknown keys, the metadata and the permission answers",
  caches?.unknown.size === 0 && caches.metadata.size === 0 && caches.modelPermission.size === 0
);
check(
  "the other copy reads the emptied permission answer",
  permission.getCachedModelPermission("k", Date.now(), 1) === undefined
);
caches?.unknown.set("bad", Date.now());
keysB.clearApiKeyCaches();
check("and the other way round", caches?.unknown.size === 0);

// ── Proxy upsert without a type ─────────────────────────────────────────────
const proxies = await import("../../src/lib/db/proxies.ts");
const made = await proxies.upsertProxy({ name: "no type", host: "198.51.100.7", port: 3128 });
check(
  "a new proxy without a type is an HTTP proxy",
  made.action === "created" && made.proxy?.type === "http",
  `${made.action} ${made.proxy?.type}`
);
const socks = await proxies.upsertProxy({
  name: "socks",
  type: "socks5",
  host: "198.51.100.8",
  port: 1080,
  status: "inactive",
});
const again = await proxies.upsertProxy({ name: "socks renamed", host: "198.51.100.8", port: 1080 });
check(
  "an update without a type keeps the stored type",
  again.action === "updated" && again.proxy?.id === socks.proxy?.id && again.proxy?.type === "socks5",
  `${again.action} ${again.proxy?.type}`
);
check("an update without a status keeps the stored status", again.proxy?.status === "inactive");
check("the update writes the fields it names", again.proxy?.name === "socks renamed");

// ── Database settings: a partial section ────────────────────────────────────
const dbSettings = await import("../../src/lib/db/databaseSettings.ts");
const before = dbSettings.getUserDatabaseSettings().cache;
const ttl = before.semanticCacheTTL + 60_000;
dbSettings.updateDatabaseSettings({ cache: { semanticCacheTTL: ttl } });
const after = dbSettings.getUserDatabaseSettings().cache;
check("a partial cache update writes its field", after.semanticCacheTTL === ttl);
check(
  "and keeps the fields it does not name",
  after.semanticCacheMaxSize === before.semanticCacheMaxSize &&
    after.semanticCacheEnabled === before.semanticCacheEnabled
);

// ── Continuation lookup ─────────────────────────────────────────────────────
const continuation = await import("../../src/lib/db/responsesContinuationStore.ts");
let lookupError = "";
let state: unknown = "unset";
try {
  state = continuation.resolvePreviousResponseState("resp_unknown", "key-1");
} catch (error) {
  lookupError = error instanceof Error ? error.message : String(error);
}
check("an unknown response id is not found, without an error", state === null && !lookupError, lookupError);

// ── Declared input modalities ───────────────────────────────────────────────
const { declaredInputModalities } = await import("../../src/lib/providerModels/inputModalities.ts");
check(
  "declared modalities are lower-cased, known and unique",
  JSON.stringify(declaredInputModalities({ input_modalities: ["Text", "IMAGE", "image", "smell"] })) ===
    JSON.stringify(["text", "image"])
);
check(
  "a feature list alone declares nothing",
  declaredInputModalities({ features: ["image-input", "file-input"] }) === undefined
);
check("a malformed declaration declares nothing", declaredInputModalities({ input_modalities: "text" }) === undefined);

// ── Error type of a failed outside call ─────────────────────────────────────
const { createErrorResponse } = await import("../../src/lib/api/errorResponse.ts");
const failedCall = await createErrorResponse({
  status: 502,
  message: "upload failed",
  type: "upstream_error",
}).json();
check("an upstream_error keeps its type", failedCall?.error?.type === "upstream_error");
const timedOut = await createErrorResponse({ status: 504, message: "no answer", type: "timeout" }).json();
check("a timeout keeps its type", timedOut?.error?.type === "timeout");

// ── Plugin activation re-reads plugin.json ──────────────────────────────────
// A plugin installed by an older version keeps a manifest snapshot made by that version's
// schema, which had no onStreamComplete hook. Activation reads plugin.json again, so the hook
// registers; a plugin.json that is broken, names another plugin or points outside its folder
// leaves the stored snapshot in charge.
{
  const { mkdtemp, mkdir: mkdirP, writeFile } = await import("node:fs/promises");
  const { tmpdir } = await import("node:os");
  const { join: joinPath } = await import("node:path");
  const { randomUUID } = await import("node:crypto");
  const pluginsDb = await import("../../src/lib/db/plugins.ts");
  const { validateManifest } = await import("../../src/lib/plugins/manifest.ts");
  const { getHooks } = await import("../../src/lib/plugins/hooks.ts");
  const { pluginManager } = await import("../../src/lib/plugins/manager.ts");

  const root = await mkdtemp(joinPath(tmpdir(), "trouteai-plugins-"));
  const entry = "export function onStreamComplete() { return null; }\n";
  const onDisk = (name: string) => ({
    name,
    version: "1.0.0",
    main: "index.mjs",
    hooks: { onStreamComplete: true },
  });
  // The snapshot an older version stored: the same plugin.json with the hook stripped.
  const install = async (name: string, pluginJson: string) => {
    const dir = joinPath(root, name);
    await mkdirP(dir, { recursive: true });
    await writeFile(joinPath(dir, "index.mjs"), entry);
    await writeFile(joinPath(dir, "plugin.json"), pluginJson);
    const snapshot = validateManifest(onDisk(name)) as unknown as Record<string, unknown>;
    delete (snapshot.hooks as Record<string, unknown>).onStreamComplete;
    pluginsDb.insertPlugin({
      id: randomUUID(),
      name,
      version: "1.0.0",
      main: "index.mjs",
      manifest: snapshot,
      hooks: [],
      pluginDir: dir,
    });
    return JSON.stringify(snapshot);
  };
  const registered = (name: string) =>
    getHooks("onStreamComplete").some((h) => h.pluginName === name);
  const activate = async (name: string) => {
    try {
      await pluginManager.activate(name);
      return "";
    } catch (error) {
      return error instanceof Error ? error.message : String(error);
    }
  };

  await install("stream-hook", JSON.stringify(onDisk("stream-hook")));
  const upgradedError = await activate("stream-hook");
  const upgraded = pluginsDb.getPluginByName("stream-hook");
  check("an older snapshot: the plugin activates", !upgradedError, upgradedError);
  check("an older snapshot: onStreamComplete registers from plugin.json", registered("stream-hook"));
  check(
    "an older snapshot: the stored manifest gets the hook",
    JSON.parse(upgraded?.manifest ?? "{}").hooks?.onStreamComplete === true
  );
  check(
    "an older snapshot: the stored hooks list gets it",
    JSON.parse(upgraded?.hooks ?? "[]").includes("onStreamComplete")
  );
  await pluginManager.deactivate("stream-hook");

  const kept: Array<[string, string]> = [
    ["broken-json", "{ not json"],
    ["invalid-manifest", JSON.stringify({ name: "invalid-manifest", version: "one" })],
    ["other-name", JSON.stringify(onDisk("someone-else"))],
    ["main-outside", JSON.stringify({ ...onDisk("main-outside"), main: "../stream-hook/index.mjs" })],
  ];
  for (const [name, pluginJson] of kept) {
    const stored = await install(name, pluginJson);
    const error = await activate(name);
    const row = pluginsDb.getPluginByName(name);
    check(`${name}: the plugin still activates from the stored snapshot`, !error, error);
    check(`${name}: the stored manifest is unchanged`, row?.manifest === stored);
    check(`${name}: no onStreamComplete from the rejected plugin.json`, !registered(name));
    await pluginManager.deactivate(name);
  }
}

process.exit(failed > 0 ? 1 : 0);
