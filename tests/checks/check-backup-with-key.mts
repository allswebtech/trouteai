// Backup with its key (Settings > Storage) and the database import that refuses accounts it cannot
// open. In process, no server, no network; the routes' handlers get plain Request objects against
// the throwaway DATA_DIR of this check. All keys and passphrases here are made up.
//   DATA_DIR=$(mktemp -d) npx tsx --tsconfig tsconfig.json tests/checks/check-backup-with-key.mts
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

const write = (line: string) => process.stdout.write(line + "\n");
const spoken: string[] = [];
for (const k of ["log", "info", "warn", "debug", "error"] as const) {
  console[k] = (...a: unknown[]) => void spoken.push(a.map(String).join(" "));
}
let failed = 0;
const check = (name: string, ok: boolean, detail = "") => {
  if (!ok) failed++;
  write(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`);
};

const dataDir = process.env.DATA_DIR;
if (!dataDir) throw new Error("DATA_DIR must be set");
const KEY_ONE = "made-up-storage-key-one-for-this-check";
const KEY_TWO = "made-up-storage-key-two-for-this-check";
const PASS = "a made-up passphrase for this check";
process.env.STORAGE_ENCRYPTION_KEY = KEY_ONE;
process.env.API_KEY_SECRET = "made-up-api-secret-one";

const enc = await import("../../src/lib/db/encryption.ts");
const { getDbInstance, resetDbInstance, SQLITE_FILE, DB_BACKUPS_DIR } =
  await import("../../src/lib/db/core.ts");
const { updateSettings } = await import("../../src/lib/db/settings.ts");
const importRoute = await import("../../src/app/api/db-backups/import/route.ts");
const exportRoute = await import("../../src/app/api/db-backups/exportAll/route.ts");
const backupsRoute = await import("../../src/app/api/db-backups/route.ts");
const resetKeys = () =>
  (enc as { resetEncryptionKeyCache?: () => void }).resetEncryptionKeyCache?.();

const req = (url: string, init: RequestInit = {}) =>
  new Request(`http://127.0.0.1:20128${url}`, init) as never;
const upload = (name: string, bytes: Buffer, headers: Record<string, string> = {}) =>
  importRoute.POST(
    req(`/api/db-backups/import?filename=${name}`, {
      method: "POST",
      body: new Uint8Array(bytes),
      headers: { "content-type": "application/octet-stream", ...headers },
    })
  );
const json = async (r: Response) => (await r.json().catch(() => ({}))) as Record<string, unknown>;
const exportSealed = (passphrase: string) =>
  exportRoute.GET(
    req("/api/db-backups/exportAll", { headers: { "x-backup-passphrase": passphrase } })
  );

const envFile = path.join(dataDir, "server.env");
const hashOf = (f: string) =>
  fs.existsSync(f) ? crypto.createHash("sha256").update(fs.readFileSync(f)).digest("hex") : "none";
// The fresh database makes its own pre-migration copy when it first opens; what counts is that
// an import that is refused adds none.
const backupsNow = () =>
  DB_BACKUPS_DIR && fs.existsSync(DB_BACKUPS_DIR)
    ? fs.readdirSync(DB_BACKUPS_DIR).sort().join(",")
    : "";
const accounts = () =>
  getDbInstance().prepare("SELECT id, api_key FROM provider_connections ORDER BY id").all() as {
    id: string;
    api_key: string;
  }[];

// ---- gateway one: two accounts sealed under key one ----
const db = getDbInstance();
await updateSettings({ requireLogin: false });
const add = (id: string, token: string) =>
  getDbInstance()
    .prepare(
      "INSERT INTO provider_connections (id, provider, auth_type, name, api_key, is_active, created_at, updated_at) VALUES (?, 'openai-compatible-x', 'apikey', ?, ?, 1, '2026-01-01', '2026-01-01')"
    )
    .run(id, id, enc.encrypt(token));
add("c1", "sk-made-up-account-one-0000000000000000");
add("c2", "sk-made-up-account-two-0000000000000000");
const plainCopy = path.join(dataDir, "plain-copy.sqlite");
await db.backup(plainCopy);
const plainBytes = fs.readFileSync(plainCopy);

// the route refuses without auth, also for the backup with its key
await updateSettings({ requireLogin: true, password: "made-up-admin-password-hash" });
const noAuthExport = await exportSealed(PASS);
const noAuthImport = await upload("x.trbk", Buffer.alloc(8192), { "x-backup-passphrase": PASS });
check(
  "the backup with its key needs sign-in (401)",
  noAuthExport.status === 401,
  `status ${noAuthExport.status}`
);
check(
  "the import of one needs sign-in (401)",
  noAuthImport.status === 401,
  `status ${noAuthImport.status}`
);
await updateSettings({ requireLogin: false });

// the sealed export
const short = await exportSealed("short");
check(
  "a passphrase under 12 characters is refused on export (400)",
  short.status === 400,
  `status ${short.status}`
);
const exp = await exportSealed(PASS);
const sealed = Buffer.from(await exp.arrayBuffer());
check(
  "the export answers a sealed .trbk file",
  exp.status === 200 && /\.trbk"/.test(exp.headers.get("content-disposition") || ""),
  `status ${exp.status}`
);
check(
  "it starts with a versioned header",
  sealed.subarray(0, 4).toString() === "TRBK" && sealed[4] === 1,
  sealed.subarray(0, 5).toString("hex")
);
check(
  "it holds neither the database, the key nor an account as plain text",
  sealed.length > 100 &&
    !sealed.includes(Buffer.from("SQLite format")) &&
    !sealed.includes(Buffer.from(KEY_ONE)) &&
    !sealed.includes(Buffer.from("made-up-account"))
);
const again = Buffer.from(await (await exportSealed(PASS)).arrayBuffer());
check(
  "each file gets its own salt and iv",
  again.length > 36 && !again.subarray(8, 36).equals(sealed.subarray(8, 36))
);

// ---- gateway two: a fresh one with another key ----
async function freshGateway(key: string) {
  resetDbInstance();
  for (const f of [SQLITE_FILE, `${SQLITE_FILE}-wal`, `${SQLITE_FILE}-shm`]) {
    if (f) fs.rmSync(f, { force: true });
  }
  if (DB_BACKUPS_DIR) fs.rmSync(DB_BACKUPS_DIR, { recursive: true, force: true });
  fs.writeFileSync(
    envFile,
    `JWT_SECRET=made-up-jwt\nSTORAGE_ENCRYPTION_KEY=${key}\nAPI_KEY_SECRET=made-up-api-secret-two\n`,
    { mode: 0o600 }
  );
  process.env.STORAGE_ENCRYPTION_KEY = key;
  process.env.API_KEY_SECRET = "made-up-api-secret-two";
  resetKeys();
  getDbInstance();
  await updateSettings({ requireLogin: false });
}
await freshGateway(KEY_TWO);

// a plain database whose accounts this gateway cannot open is refused, never imported
const beforeDb = hashOf(SQLITE_FILE!);
const beforeBackups = backupsNow();
const bad = await upload("backup.sqlite", plainBytes);
const badJson = await json(bad);
check(
  "an import over accounts this key cannot open answers an error",
  bad.status === 400 && typeof badJson.error === "string",
  `status ${bad.status}`
);
check("and never says imported", badJson.imported !== true, JSON.stringify(badJson).slice(0, 80));
check(
  "and says how many, in words",
  /2 of 2 accounts .*cannot be opened/.test(String(badJson.error)),
  String(badJson.error).slice(0, 90)
);
check(
  "nothing was replaced: no accounts, same database, no pre-import copy",
  accounts().length === 0 && hashOf(SQLITE_FILE!) === beforeDb && backupsNow() === beforeBackups
);

// a wrong passphrase: refused, nothing written
const beforeEnv = hashOf(envFile);
const wrong = await upload("b.trbk", sealed, { "x-backup-passphrase": "not the right passphrase" });
const wrongJson = await json(wrong);
check(
  "a wrong passphrase is refused with words (400)",
  wrong.status === 400 &&
    wrongJson.imported !== true &&
    /passphrase is wrong/.test(String(wrongJson.error)),
  `${wrong.status} ${String(wrongJson.error).slice(0, 60)}`
);
check(
  "and nothing was written: database, server.env, backups and the running key unchanged",
  hashOf(SQLITE_FILE!) === beforeDb &&
    hashOf(envFile) === beforeEnv &&
    backupsNow() === beforeBackups &&
    accounts().length === 0 &&
    process.env.STORAGE_ENCRYPTION_KEY === KEY_TWO
);

// a changed file: GCM refuses it
for (const [what, at] of [
  ["a byte of the ciphertext", sealed.length - 1],
  ["a byte of the salt in the header", 10],
  ["the auth tag", 40],
] as const) {
  const bent = Buffer.from(sealed);
  bent[at] ^= 1;
  const r = await upload("b.trbk", bent, { "x-backup-passphrase": PASS });
  const j = await json(r);
  check(
    `a file with ${what} changed is refused`,
    r.status === 400 && j.imported !== true && /changed or damaged/.test(String(j.error)),
    `${r.status} ${String(j.error).slice(0, 60)}`
  );
}
const cut = await upload("b.trbk", sealed.subarray(0, sealed.length - 100), {
  "x-backup-passphrase": PASS,
});
check("a file cut short is refused", cut.status === 400 && (await json(cut)).imported !== true);
check(
  "and none of them wrote anything",
  hashOf(SQLITE_FILE!) === beforeDb &&
    hashOf(envFile) === beforeEnv &&
    backupsNow() === beforeBackups
);

// M2: the running key comes from .env or the environment, not server.env: refused with 409
const ownEnv = fs.readFileSync(envFile, "utf8");
fs.writeFileSync(envFile, ownEnv.replace(KEY_TWO, "made-up-key-in-server-env-only"), {
  mode: 0o600,
});
const envBefore409 = hashOf(envFile);
const outside = await upload("b.trbk", sealed, { "x-backup-passphrase": PASS });
const outsideJson = await json(outside);
check(
  "a sealed import where the key is set outside server.env is refused (409) with where and what to do",
  outside.status === 409 &&
    outsideJson.imported !== true &&
    /\.env file or from its environment/.test(String(outsideJson.error)) &&
    /into server\.env/.test(String(outsideJson.error)),
  `${outside.status} ${String(outsideJson.error).slice(0, 70)}`
);
check(
  "and nothing was written",
  hashOf(SQLITE_FILE!) === beforeDb &&
    hashOf(envFile) === envBefore409 &&
    backupsNow() === beforeBackups &&
    process.env.STORAGE_ENCRYPTION_KEY === KEY_TWO
);
fs.writeFileSync(envFile, ownEnv, { mode: 0o600 });

// Restore through the route
const restore = (backupId: string) =>
  backupsRoute.POST(
    req("/api/db-backups", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ backupId }),
    })
  );
// gateway two gets an account of its own before the import, under its own key
add("b-own", "sk-made-up-gateway-two-own-000000000000");

// the right passphrase: the backup round-trips onto the fresh gateway
const ok = await upload("b.trbk", sealed, { "x-backup-passphrase": PASS });
const okJson = await json(ok);
check(
  "a backup with its key imports",
  ok.status === 200 && okJson.imported === true && okJson.keyImported === true,
  JSON.stringify(okJson).slice(0, 120)
);
const rows = accounts();
check(
  "both accounts are there and open to what was saved",
  rows.length === 2 &&
    rows[0].api_key.startsWith("enc:v1:") &&
    enc.decrypt(rows[0].api_key) === "sk-made-up-account-one-0000000000000000" &&
    enc.decrypt(rows[1].api_key) === "sk-made-up-account-two-0000000000000000"
);
const envText = fs.existsSync(envFile) ? fs.readFileSync(envFile, "utf8") : "";
check(
  "the key is kept in server.env for the next start, mode 600, other lines kept",
  envText.includes(`STORAGE_ENCRYPTION_KEY=${KEY_ONE}\n`) &&
    !envText.includes(KEY_TWO) &&
    envText.includes("API_KEY_SECRET=made-up-api-secret-one") &&
    envText.includes("JWT_SECRET=made-up-jwt") &&
    (fs.statSync(envFile).mode & 0o777) === 0o600
);
check(
  "the running gateway now has the key of the backup",
  process.env.STORAGE_ENCRYPTION_KEY === KEY_ONE
);

// M1 (a): the previous key is kept beside the pre-import copy, mode 600, and the answer says so
const preName = String(okJson.previousKeyKept || "");
const keyFile = path.join(DB_BACKUPS_DIR!, preName + "-key");
check(
  "the answer names the pre-import copy that keeps the previous key",
  /_pre-import\.sqlite$/.test(preName) && /previous key is kept/.test(String(okJson.note)),
  preName
);
check(
  "the previous key is written beside it, mode 600",
  fs.existsSync(keyFile) &&
    fs.readFileSync(keyFile, "utf8").includes(`STORAGE_ENCRYPTION_KEY=${KEY_TWO}`) &&
    (fs.statSync(keyFile).mode & 0o777) === 0o600
);
const listed = (await json(await backupsRoute.GET(req("/api/db-backups")))) as unknown;
check("the key file is not listed as a backup", !JSON.stringify(listed).includes("-key"));

// M1 (b): restoring the pre-import copy brings its account back with the kept key
const back = preName ? await restore(preName) : new Response("{}", { status: 599 });
const backJson = await json(back);
const backRows = accounts();
check(
  "restoring the pre-import copy works with the key kept beside it",
  back.status === 200 && backJson.restored === true && backJson.keyRestored === true,
  `${back.status} ${JSON.stringify(backJson).slice(0, 90)}`
);
check(
  "its own account opens again, and server.env and the running key are the previous key",
  backRows.length === 1 &&
    enc.decrypt(backRows[0].api_key) === "sk-made-up-gateway-two-own-000000000000" &&
    process.env.STORAGE_ENCRYPTION_KEY === KEY_TWO &&
    fs.readFileSync(envFile, "utf8").includes(`STORAGE_ENCRYPTION_KEY=${KEY_TWO}\n`) &&
    !fs.readFileSync(envFile, "utf8").includes(KEY_ONE),
  `rows ${backRows.length}`
);

// a plain import of accounts this gateway can open still works as before
await freshGateway(KEY_ONE);
const plainOk = await upload("backup.sqlite", plainBytes);
const plainJson = await json(plainOk);
check(
  "a plain import of accounts this key opens still works",
  plainOk.status === 200 && plainJson.imported === true && plainJson.keyImported === undefined,
  `status ${plainOk.status}`
);

// the page: the notice after an import or restore carries what the answer adds
const notices =
  await import("../../src/app/(dashboard)/dashboard/settings/components/storageNotices.ts");
const en = JSON.parse(fs.readFileSync("src/i18n/messages/en.json", "utf8")).settings as Record<
  string,
  string
>;
const tEn = (key: string, values: Record<string, unknown> = {}) =>
  (en[key] ?? key).replace(/\{(\w+)\}/g, (_m, k) => String(values[k]));
const importLine = notices.importSuccessMessage(tEn, okJson);
check(
  "the page's import notice shows where the previous key was kept",
  importLine.startsWith("Data brought in! 2 accounts") &&
    importLine.includes(String(okJson.note)) &&
    importLine.includes(preName),
  importLine.slice(0, 90)
);
const restoreLine = notices.restoreSuccessMessage(tEn, backJson);
check(
  "the page's restore notice says the backup's own key was put back",
  restoreLine.startsWith("Restored! 1 accounts") &&
    restoreLine.includes(en.restoreKeyRestored ?? "\u0000"),
  restoreLine.slice(0, 90)
);
check(
  "a plain import or restore shows only the counts",
  notices.importSuccessMessage(tEn, plainJson) ===
    tEn("importSuccess", {
      connections: plainJson.connectionCount,
      nodes: plainJson.nodeCount,
      combos: plainJson.comboCount,
      apiKeys: plainJson.apiKeyCount,
    })
);
const pageSrc = fs.readFileSync(
  "src/app/(dashboard)/dashboard/settings/components/SystemStorageTab.tsx",
  "utf8"
);
check(
  "the storage page uses these notices for import and restore",
  /message: importSuccessMessage\(t, data\)/.test(pageSrc) &&
    /message: restoreSuccessMessage\(t, data\)/.test(pageSrc)
);

// ---- Restore is never refused for accounts it cannot open; it picks the key that opens most ----
await freshGateway(KEY_TWO);
fs.mkdirSync(DB_BACKUPS_DIR!, { recursive: true });
process.env.STORAGE_ENCRYPTION_KEY = KEY_ONE;
resetKeys();
const staleValue = enc.encrypt("sk-made-up-stale-account-000000000000") as string;
process.env.STORAGE_ENCRYPTION_KEY = KEY_TWO;
resetKeys();
add("own-1", "sk-made-up-own-one-00000000000000000000");
add("own-2", "sk-made-up-own-two-00000000000000000000");
getDbInstance()
  .prepare(
    "INSERT INTO provider_connections (id, provider, auth_type, name, api_key, is_active, created_at, updated_at) VALUES ('stale', 'openai-compatible-x', 'apikey', 'stale', ?, 1, '2026-01-01', '2026-01-01')"
  )
  .run(staleValue);
const oneStale = "db_2026-01-02T00-00-00-000Z_manual.sqlite";
await getDbInstance().backup(path.join(DB_BACKUPS_DIR!, oneStale));
const keyFor = (name: string, key: string) =>
  fs.writeFileSync(path.join(DB_BACKUPS_DIR!, name + "-key"), `STORAGE_ENCRYPTION_KEY=${key}\n`, {
    mode: 0o600,
  });

const r1 = await restore(oneStale);
const j1 = await json(r1);
check(
  "a backup with one stale account and no kept key restores, and says 1 cannot be opened",
  r1.status === 200 &&
    j1.restored === true &&
    j1.keyRestored === undefined &&
    j1.unreadableAccounts === 1,
  `${r1.status} ${JSON.stringify(j1).slice(0, 90)}`
);
check(
  "its notice says so in plain words",
  notices.restoreSuccessMessage(tEn, j1).includes(tEn("restoreUnreadable", { count: 1 })),
  notices.restoreSuccessMessage(tEn, j1).slice(0, 120)
);

const fewer = "db_2026-01-03T00-00-00-000Z_manual.sqlite";
fs.copyFileSync(path.join(DB_BACKUPS_DIR!, oneStale), path.join(DB_BACKUPS_DIR!, fewer));
keyFor(fewer, KEY_ONE);
const r3 = await restore(fewer);
const j3 = await json(r3);
check(
  "a kept key that opens fewer accounts is not used",
  r3.status === 200 &&
    j3.keyRestored === undefined &&
    j3.unreadableAccounts === 1 &&
    process.env.STORAGE_ENCRYPTION_KEY === KEY_TWO &&
    !fs.readFileSync(envFile, "utf8").includes(KEY_ONE),
  `${r3.status} ${JSON.stringify(j3).slice(0, 90)}`
);

const more = "db_2026-01-04T00-00-00-000Z_manual.sqlite";
fs.copyFileSync(plainCopy, path.join(DB_BACKUPS_DIR!, more));
keyFor(more, KEY_ONE);
const envOwn = fs.readFileSync(envFile, "utf8");
fs.writeFileSync(envFile, envOwn.replace(KEY_TWO, "made-up-key-in-server-env-only"), {
  mode: 0o600,
});
const r4 = await restore(more);
const j4 = await json(r4);
check(
  "with the key set outside server.env, the kept key is not used and the answer says why",
  r4.status === 200 &&
    j4.restored === true &&
    j4.keyRestored === undefined &&
    j4.unreadableAccounts === 2 &&
    j4.keptKeyNotUsed === "key-set-outside-server-env" &&
    process.env.STORAGE_ENCRYPTION_KEY === KEY_TWO,
  `${r4.status} ${JSON.stringify(j4).slice(0, 90)}`
);
fs.writeFileSync(envFile, envOwn, { mode: 0o600 });
const line4 = notices.restoreSuccessMessage(tEn, j4);
check(
  "the page shows the en.json words for the kept-key code, not the code",
  !!en.restoreKeptKeyNotUsed &&
    line4.includes(en.restoreKeptKeyNotUsed) &&
    !line4.includes("key-set-outside"),
  line4.slice(0, 100)
);
const typeOf = (d: Record<string, unknown>) =>
  (notices as { storageNoticeType?: (d: Record<string, unknown>) => string }).storageNoticeType?.(
    d
  );
check(
  "a restore with unreadable accounts or an unused kept key shows a warning notice",
  typeOf(j1) === "warning" && typeOf(j4) === "warning",
  `${typeOf(j1)} ${typeOf(j4)}`
);

const r2 = await restore(more);
const j2 = await json(r2);
check(
  "a kept key that opens more accounts is used",
  r2.status === 200 &&
    j2.keyRestored === true &&
    j2.unreadableAccounts === 0 &&
    process.env.STORAGE_ENCRYPTION_KEY === KEY_ONE &&
    fs.readFileSync(envFile, "utf8").includes(`STORAGE_ENCRYPTION_KEY=${KEY_ONE}\n`) &&
    accounts().every((a) => typeof enc.decrypt(a.api_key) === "string"),
  `${r2.status} ${JSON.stringify(j2).slice(0, 90)}`
);

check(
  "a clean restore and import still show a success notice",
  typeOf(j2) === "success" && typeOf(okJson) === "success",
  `${typeOf(j2)} ${typeOf(okJson)}`
);
check(
  "the page sets the notice type from the answer and has a warning style",
  /type: storageNoticeType\(data\),\s*message: restoreSuccessMessage/.test(pageSrc) &&
    /type: storageNoticeType\(data\),\s*message: importSuccessMessage/.test(pageSrc) &&
    /isWarning\s*\?\s*"bg-warning-soft text-warning-text border border-warning\/30"/.test(pageSrc)
);

const said = spoken.join("\n");
check(
  "no passphrase, key or account value was logged",
  ![PASS, KEY_ONE, KEY_TWO, "made-up-account", "not the right passphrase"].some((s) =>
    said.includes(s)
  )
);

write(failed ? `${failed} failed` : "all passed");
process.exit(failed ? 1 : 0);
