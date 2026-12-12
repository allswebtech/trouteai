// Plugins under the Node.js permission model (PLUGIN_PERMISSION_MODEL_ENABLED, off by default),
// the plugin folder override and the plugin row an install writes (src/lib/plugins):
// - flag off: a plugin is spawned exactly as before; one that declares no permissions still
//   reads files outside its folder and runs child processes, and gets no PLUGIN_DATA_DIR;
// - flag on: the same plugin reads its own folder only; an outside read, a child process and a
//   write to its data folder fail with ERR_ACCESS_DENIED; declared file-write opens the data
//   folder (and PLUGIN_DATA_DIR names it), declared exec allows child processes;
// - pluginManager.activate() passes the flag to the loader;
// - TROUTEAI_PLUGINS_DIR moves the plugin folder (also without HOME), a blank value counts as
//   unset, and without HOME the folder falls back to /tmp;
// - an install's row has only the enabled hooks, in a fixed order.
// Offline, in the check's own data folder (run.sh). Run from the repository root:
//   sh tests/checks/run.sh check-lib-b-plugin-permissions.mts
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

process.env.TROUTEAI_DISABLE_BACKGROUND_SERVICES = "1";

let failed = 0;
function check(name: string, ok: boolean, detail = "") {
  if (!ok) failed++;
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`);
}
const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

const BASE_DIR = await mkdtemp(join(tmpdir(), "trouteai-plugin-permissions-"));
const PLUGIN_ROOT = join(BASE_DIR, "plugins");
const SOURCE_ROOT = join(BASE_DIR, "plugin-sources");
const PROBE_DIR = join(BASE_DIR, "probe", "perm-probe");
const PROBE_DATA = join(BASE_DIR, "probe-data", "perm-probe");
const OUTSIDE_FILE = join(BASE_DIR, "outside", "secret.txt");
const PROBE_ENTRY = join(PROBE_DIR, "index.mjs");

// The manager singleton reads the plugin folder once, when it is first imported.
process.env.TROUTEAI_PLUGINS_DIR = PLUGIN_ROOT;
delete process.env.PLUGIN_PERMISSION_MODEL_ENABLED;

await mkdir(PLUGIN_ROOT, { recursive: true });
await mkdir(PROBE_DIR, { recursive: true });
await mkdir(join(BASE_DIR, "outside"), { recursive: true });
await writeFile(OUTSIDE_FILE, "outside-secret", "utf-8");

// The probe reports what it could do through its onRequest answer, so the check does not
// depend on the probe being able to write anywhere.
const PROBE_SOURCE = `
import { readFileSync, writeFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { join } from "node:path";
function attempt(fn) {
  try {
    return { ok: true, value: fn() };
  } catch (err) {
    return { ok: false, code: err && err.code ? err.code : String(err) };
  }
}
export async function onRequest(ctx) {
  const dataDir = process.env.PLUGIN_DATA_DIR || ctx.metadata.dataDir;
  return {
    metadata: {
      ownRead: attempt(() => readFileSync(new URL(import.meta.url), "utf-8").length > 0),
      outsideRead: attempt(() => readFileSync(ctx.metadata.outsideFile, "utf-8")),
      exec: attempt(() =>
        execFileSync(process.execPath, ["-e", "process.stdout.write('child-ran')"]).toString()
      ),
      dataWrite: attempt(() => {
        writeFileSync(join(dataDir, "probe.txt"), "written");
        return readFileSync(join(dataDir, "probe.txt"), "utf-8");
      }),
      pluginDataDirEnv: process.env.PLUGIN_DATA_DIR ?? null,
    },
  };
}
`;
await writeFile(PROBE_ENTRY, PROBE_SOURCE, "utf-8");

const { loadPlugin } = await import("../../src/lib/plugins/loader.ts");
const { validateManifest } = await import("../../src/lib/plugins/manifest.ts");
const { buildPermissionModelArgs, getPluginDataDir, resolvePermissionFlag } = await import(
  "../../src/lib/plugins/permissionModel.ts"
);
const { pluginRegistration } = await import("../../src/lib/plugins/pluginRegistration.ts");
const scanner = await import("../../src/lib/plugins/scanner.ts");
const { FEATURE_FLAG_DEFINITIONS } = await import(
  "../../src/shared/constants/featureFlagDefinitions.ts"
);

type Attempt = { ok: boolean; value?: unknown; code?: string };
type Probe = {
  ownRead: Attempt;
  outsideRead: Attempt;
  exec: Attempt;
  dataWrite: Attempt;
  pluginDataDirEnv: string | null;
};

function probeManifest(permissions: string[]) {
  return validateManifest({
    name: "perm-probe",
    version: "1.0.0",
    main: "index.mjs",
    hooks: { onRequest: true },
    requires: { permissions },
  });
}

async function runProbe(
  permissions: string[],
  options: Parameters<typeof loadPlugin>[2]
): Promise<Probe | undefined> {
  let loaded: Awaited<ReturnType<typeof loadPlugin>> | undefined;
  try {
    loaded = await loadPlugin(PROBE_ENTRY, probeManifest(permissions), {
      hookTimeoutMs: 20_000,
      ...options,
    });
    const result = (await loaded.plugin.onRequest?.({
      requestId: "perm-probe",
      body: {},
      model: "m",
      metadata: { outsideFile: OUTSIDE_FILE, dataDir: PROBE_DATA },
    } as never)) as { metadata?: Probe } | undefined;
    return result?.metadata;
  } finally {
    loaded?.cleanup();
  }
}

const DENIED = { ok: false, code: "ERR_ACCESS_DENIED" };

try {
  const flag = FEATURE_FLAG_DEFINITIONS.find((f) => f.key === "PLUGIN_PERMISSION_MODEL_ENABLED");
  check(
    "the permission model flag is a boolean security flag, off by default",
    flag?.defaultValue === "false" && flag?.type === "boolean" && flag?.category === "security"
  );

  // ── loader ──
  await mkdir(PROBE_DATA, { recursive: true });
  const off = await runProbe([], {});
  check(
    "flag off: a plugin without permissions still reads outside its folder and runs children",
    off?.ownRead.ok === true &&
      same(off?.outsideRead, { ok: true, value: "outside-secret" }) &&
      same(off?.exec, { ok: true, value: "child-ran" }) &&
      off?.dataWrite.ok === true,
    JSON.stringify(off)
  );
  check("flag off: the plugin environment is unchanged", off?.pluginDataDirEnv === null);

  const confined = await runProbe([], {
    permissionModel: true,
    pluginDir: PROBE_DIR,
    dataDir: PROBE_DATA,
  });
  check(
    "flag on: a plugin without permissions reads its own folder only and runs no children",
    confined?.ownRead.ok === true &&
      same(confined?.outsideRead, DENIED) &&
      same(confined?.exec, DENIED) &&
      same(confined?.dataWrite, DENIED),
    JSON.stringify(confined)
  );

  await rm(PROBE_DATA, { recursive: true, force: true });
  const granted = await runProbe(["file-write", "exec"], {
    permissionModel: true,
    pluginDir: PROBE_DIR,
    dataDir: PROBE_DATA,
  });
  const written = await readFile(join(PROBE_DATA, "probe.txt"), "utf-8").catch(() => null);
  check(
    "flag on: declared file-write and exec are granted, an outside read stays denied",
    granted?.pluginDataDirEnv === PROBE_DATA &&
      same(granted?.dataWrite, { ok: true, value: "written" }) &&
      written === "written" &&
      same(granted?.exec, { ok: true, value: "child-ran" }) &&
      same(granted?.outsideRead, DENIED),
    JSON.stringify(granted)
  );

  const missingDir = await loadPlugin(PROBE_ENTRY, probeManifest([]), {
    permissionModel: true,
    pluginDir: join(BASE_DIR, "no-such-folder"),
  }).then(
    (loaded) => {
      loaded.cleanup();
      return "loaded";
    },
    () => "refused"
  );
  check("flag on: a plugin folder that does not exist is refused, not run", missingDir === "refused");

  // ── the arguments ──
  const base = {
    hostScriptPath: "/tmp/host.mjs",
    pluginDir: "/p/plugins/x",
    dataDir: "/p/plugin-data/x",
    permissionFlag: "--permission",
  };
  check(
    "no permissions: the host script and the plugin folder are readable, nothing else",
    same(buildPermissionModelArgs({ ...base, permissions: [] }), [
      "--permission",
      "--allow-fs-read=/tmp/host.mjs",
      "--allow-fs-read=/p/plugins/x",
    ])
  );
  check(
    "file-read opens the data folder for reads; network and env add no flag",
    same(buildPermissionModelArgs({ ...base, permissions: ["network", "env", "file-read"] }), [
      "--permission",
      "--allow-fs-read=/tmp/host.mjs",
      "--allow-fs-read=/p/plugins/x",
      "--allow-fs-read=/p/plugin-data/x",
    ])
  );
  check(
    "file-write opens the data folder for reads and writes; exec allows child processes",
    same(buildPermissionModelArgs({ ...base, permissions: ["file-write", "exec"] }), [
      "--permission",
      "--allow-fs-read=/tmp/host.mjs",
      "--allow-fs-read=/p/plugins/x",
      "--allow-fs-read=/p/plugin-data/x",
      "--allow-fs-write=/p/plugin-data/x",
      "--allow-child-process",
    ])
  );
  check(
    "the flag name is --permission, with the older name only for a runtime without it",
    resolvePermissionFlag(new Set(["--permission"])) === "--permission" &&
      resolvePermissionFlag(new Set()) === "--experimental-permission" &&
      resolvePermissionFlag() === "--permission"
  );
  check(
    "a plugin's data folder is plugin-data/<name> next to the plugin folder",
    getPluginDataDir(PLUGIN_ROOT, "perm-probe") === join(BASE_DIR, "plugin-data", "perm-probe")
  );

  // ── the plugin row ──
  const full = validateManifest({
    name: "test-plugin",
    version: "1.0.0",
    description: "Test plugin",
    hooks: { onStreamComplete: true, onRequest: true, onResponse: false, onInstall: true },
    requires: { permissions: ["network", "file-read"] },
    enabledByDefault: true,
  });
  const row = pluginRegistration(full, "test-plugin", "/tmp/test-plugin", "test-id");
  check(
    "an install's row has the enabled hooks only, in a fixed order, and the manifest's fields",
    same(row.hooks, ["onRequest", "onInstall", "onStreamComplete"]) &&
      row.id === "test-id" &&
      row.name === "test-plugin" &&
      row.version === "1.0.0" &&
      row.pluginDir === "/tmp/test-plugin" &&
      row.enabled === true &&
      row.manifest === (full as unknown) &&
      row.configSchema === (full.configSchema as unknown) &&
      same(row.permissions, ["network", "file-read"])
  );
  const bare = validateManifest({ name: "test-plugin", version: "1.0.0" });
  const bareRow = pluginRegistration(bare, "test-plugin", "/tmp/test-plugin", "test-id");
  check(
    "a default manifest gives no hooks and keeps its defaults",
    same(bareRow.hooks, []) &&
      bareRow.enabled === bare.enabledByDefault &&
      bareRow.main === bare.main &&
      same(bareRow.tags, bare.tags)
  );

  // ── the plugin folder ──
  const KEYS = ["TROUTEAI_PLUGINS_DIR", "HOME", "USERPROFILE"] as const;
  const withEnv = <T,>(env: Partial<Record<(typeof KEYS)[number], string>>, fn: () => T): T => {
    const saved = KEYS.map((k) => [k, process.env[k]] as const);
    try {
      for (const k of KEYS) {
        if (env[k] === undefined) delete process.env[k];
        else process.env[k] = env[k];
      }
      return fn();
    } finally {
      for (const [k, v] of saved) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
    }
  };
  const dirOf = (env: Partial<Record<(typeof KEYS)[number], string>>) =>
    withEnv(env, () => scanner.getDefaultPluginDir());
  check(
    "TROUTEAI_PLUGINS_DIR wins over HOME",
    dirOf({ TROUTEAI_PLUGINS_DIR: "/opt/trouteai/plugins", HOME: "/srv/other-user" }) ===
      "/opt/trouteai/plugins"
  );
  check(
    "TROUTEAI_PLUGINS_DIR works for a process without HOME",
    dirOf({ TROUTEAI_PLUGINS_DIR: "/mnt/plugins" }) === "/mnt/plugins"
  );
  check(
    "unset or blank: the folder is HOME/.trouteai/plugins",
    dirOf({ HOME: "/srv/tester" }) === join("/srv/tester", ".trouteai", "plugins") &&
      dirOf({ TROUTEAI_PLUGINS_DIR: "   ", HOME: "/srv/tester" }) ===
        join("/srv/tester", ".trouteai", "plugins")
  );
  check(
    "no override and no home: the folder is /tmp/.trouteai/plugins",
    dirOf({}) === join("/tmp", ".trouteai", "plugins")
  );
  const mounted = mkdtempSync(join(tmpdir(), "trouteai-plugins-dir-"));
  try {
    mkdirSync(join(mounted, "bind-mounted"));
    writeFileSync(
      join(mounted, "bind-mounted", "plugin.json"),
      JSON.stringify({ name: "bind-mounted", version: "1.0.0" })
    );
    writeFileSync(join(mounted, "bind-mounted", "index.js"), "module.exports = {};");
    const found = await scanner.scanPluginDir(dirOf({ TROUTEAI_PLUGINS_DIR: mounted }));
    check(
      "the scanner reads the overridden folder (a mounted folder in a container without HOME)",
      found.plugins.length === 1 && found.plugins[0].name === "bind-mounted"
    );
  } finally {
    rmSync(mounted, { recursive: true, force: true });
  }

  // ── the manager ──
  const { pluginManager } = await import("../../src/lib/plugins/manager.ts");
  check("the manager installs into TROUTEAI_PLUGINS_DIR", pluginManager.getSourcesDir() === SOURCE_ROOT);
  const probeActivated = async (name: string) => {
    const dir = join(SOURCE_ROOT, name);
    await mkdir(dir, { recursive: true });
    await writeFile(
      join(dir, "plugin.json"),
      JSON.stringify({
        name,
        version: "1.0.0",
        main: "index.mjs",
        hooks: { onRequest: true },
        requires: { permissions: [] },
      })
    );
    await writeFile(join(dir, "index.mjs"), PROBE_SOURCE);
    await pluginManager.install(dir);
    await pluginManager.activate(name);
    const loaded = pluginManager.getLoaded(name);
    const result = (await loaded?.plugin.onRequest?.({
      requestId: name,
      body: {},
      model: "m",
      metadata: { outsideFile: OUTSIDE_FILE, dataDir: join(BASE_DIR, "unused") },
    } as never)) as { metadata?: Probe } | undefined;
    await pluginManager.deactivate(name).catch(() => {});
    return result?.metadata;
  };
  const mgrOff = await probeActivated("perm-manager-off");
  check(
    "manager, flag off (the default): an activated plugin keeps full process rights",
    same(mgrOff?.outsideRead, { ok: true, value: "outside-secret" }) &&
      same(mgrOff?.exec, { ok: true, value: "child-ran" }),
    JSON.stringify(mgrOff)
  );
  process.env.PLUGIN_PERMISSION_MODEL_ENABLED = "true";
  let mgrOn: Probe | undefined;
  try {
    mgrOn = await probeActivated("perm-manager-on");
  } finally {
    delete process.env.PLUGIN_PERMISSION_MODEL_ENABLED;
  }
  check(
    "manager, flag on: an activated plugin without permissions is confined",
    same(mgrOn?.outsideRead, DENIED) && same(mgrOn?.exec, DENIED),
    JSON.stringify(mgrOn)
  );
  check(
    "manager, flag on: a plugin without file permissions gets no data folder",
    !existsSync(join(BASE_DIR, "plugin-data", "perm-manager-on"))
  );
} catch (err) {
  check("the check ran to the end", false, (err as Error)?.stack ?? String(err));
} finally {
  await rm(BASE_DIR, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
}

console.log(failed ? `${failed} failed` : "all passed");
process.exit(failed ? 1 : 0);
