/**
 * Backup with its key: the database plus the key settings that open its accounts, sealed with a
 * passphrase the owner types.
 *
 * Why: the accounts in storage.sqlite are encrypted with STORAGE_ENCRYPTION_KEY (kept in
 * server.env). A database imported into a gateway that has another key gives rows nobody can open.
 * A backup with its key carries both, sealed, so a fresh gateway gets accounts it can use.
 *
 * File format, version 1 (Node's own crypto only):
 *   header (36 bytes) = "TRBK" | version (1) | log2 N (1) | r (1) | p (1) | salt (16) | iv (12)
 *   then the GCM auth tag (16) and the AES-256-GCM ciphertext. The whole header is the
 *   authenticated data, so a changed version, parameter, salt or iv fails the tag.
 *   key = scrypt(passphrase NFKC, salt, 32, N, r, p)
 *   plain text = u32 length of the key lines | key lines (NAME=value, one per line) | sqlite file
 */
import { createCipheriv, createDecipheriv, randomBytes, scrypt } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { makeOpenCheck, resetEncryptionKeyCache } from "@/lib/db/encryption";

export const SEALED_EXTENSION = ".trbk";
export const PASSPHRASE_HEADER = "x-backup-passphrase";
export const PASSPHRASE_MIN = 12;
const PASSPHRASE_MAX = 1024;

const MAGIC = Buffer.from("TRBK");
const VERSION = 1;
const SALT = 16;
const IV = 12;
const TAG = 16;
const HEADER = MAGIC.length + 4 + SALT + IV;
/** scrypt cost for new files: N = 2^17, r = 8, p = 1 (128 MiB, about 0.3 s). */
const LOG_N = 17;
const R = 8;
const P = 1;
/** What an opened file may ask for: enough room for stronger files, never an unbounded cost. */
const LOG_N_RANGE = [15, 18] as const;
const P_MAX = 4;
const KEY_LINES_MAX = 64 * 1024;

/** The only settings a backup with its key carries: what opens the accounts and checks the keys. */
const KEY_NAMES = [
  "STORAGE_ENCRYPTION_KEY",
  "STORAGE_ENCRYPTION_KEY_VERSION",
  "API_KEY_SECRET",
] as const;

export class BackupKeyError extends Error {
  status: number;
  constructor(message: string, status = 400) {
    super(message);
    this.name = "BackupKeyError";
    this.status = status;
  }
}

export const isSealedName = (name: string) => name.endsWith(SEALED_EXTENSION);

/** Words for a passphrase that cannot be used, or null when it can. */
export function passphraseProblem(passphrase: unknown): string | null {
  if (typeof passphrase !== "string") return "Type a passphrase.";
  const n = passphrase.normalize("NFKC").length;
  if (n < PASSPHRASE_MIN) return `The passphrase needs at least ${PASSPHRASE_MIN} characters.`;
  if (n > PASSPHRASE_MAX) return `The passphrase may have at most ${PASSPHRASE_MAX} characters.`;
  return null;
}

function derive(passphrase: string, salt: Buffer, logN: number, r: number, p: number) {
  const N = 2 ** logN;
  return new Promise<Buffer>((resolve, reject) =>
    scrypt(
      passphrase.normalize("NFKC"),
      salt,
      32,
      { N, r, p, maxmem: 128 * N * r * p + 32 * 1024 * 1024 },
      (err, key) => (err ? reject(err) : resolve(key))
    )
  );
}

export async function sealWithPassphrase(plain: Buffer, passphrase: string): Promise<Buffer> {
  const problem = passphraseProblem(passphrase);
  if (problem) throw new BackupKeyError(problem);
  const header = Buffer.concat([
    MAGIC,
    Buffer.from([VERSION, LOG_N, R, P]),
    randomBytes(SALT),
    randomBytes(IV),
  ]);
  const salt = header.subarray(MAGIC.length + 4, MAGIC.length + 4 + SALT);
  const iv = header.subarray(MAGIC.length + 4 + SALT, HEADER);
  const key = await derive(passphrase, salt, LOG_N, R, P);
  const cipher = createCipheriv("aes-256-gcm", key, iv, { authTagLength: TAG });
  cipher.setAAD(header);
  const ct = Buffer.concat([cipher.update(plain), cipher.final()]);
  key.fill(0);
  return Buffer.concat([header, cipher.getAuthTag(), ct]);
}

export async function openWithPassphrase(sealed: Buffer, passphrase: string): Promise<Buffer> {
  if (sealed.length <= HEADER + TAG || !sealed.subarray(0, MAGIC.length).equals(MAGIC)) {
    throw new BackupKeyError("This file is not a backup with its key.");
  }
  const [version, logN, r, p] = sealed.subarray(MAGIC.length, MAGIC.length + 4);
  if (version !== VERSION) {
    throw new BackupKeyError(
      "This backup with its key was made by a newer TRouteAI. Update this gateway first."
    );
  }
  if (logN < LOG_N_RANGE[0] || logN > LOG_N_RANGE[1] || r !== R || p < 1 || p > P_MAX) {
    throw new BackupKeyError("This file is not a backup with its key.");
  }
  const problem = passphraseProblem(passphrase);
  if (problem) throw new BackupKeyError(problem);
  const header = sealed.subarray(0, HEADER);
  const salt = header.subarray(MAGIC.length + 4, MAGIC.length + 4 + SALT);
  const iv = header.subarray(MAGIC.length + 4 + SALT, HEADER);
  const tag = sealed.subarray(HEADER, HEADER + TAG);
  const key = await derive(passphrase, salt, logN, r, p);
  try {
    const decipher = createDecipheriv("aes-256-gcm", key, iv, { authTagLength: TAG });
    decipher.setAAD(header);
    decipher.setAuthTag(tag);
    return Buffer.concat([decipher.update(sealed.subarray(HEADER + TAG)), decipher.final()]);
  } catch {
    throw new BackupKeyError(
      "The passphrase is wrong, or the file was changed or damaged. Nothing was imported."
    );
  } finally {
    key.fill(0);
  }
}

/** The key settings of the running gateway, one NAME=value per line. */
export function keyLinesFromEnv(env: NodeJS.ProcessEnv = process.env): string {
  return KEY_NAMES.filter((n) => typeof env[n] === "string" && env[n]!.trim())
    .map((n) => `${n}=${env[n]!.trim()}`)
    .join("\n");
}

export function packKeyBackup(sqlite: Buffer, keyLines: string): Buffer {
  const lines = Buffer.from(keyLines, "utf8");
  const head = Buffer.alloc(4);
  head.writeUInt32BE(lines.length);
  return Buffer.concat([head, lines, sqlite]);
}

export function unpackKeyBackup(plain: Buffer): { sqlite: Buffer; keys: Record<string, string> } {
  const n = plain.length >= 4 ? plain.readUInt32BE(0) : -1;
  if (n < 0 || n > KEY_LINES_MAX || plain.length < 4 + n) {
    throw new BackupKeyError("The backup is cut short.");
  }
  const keys = parseKeyLines(plain.subarray(4, 4 + n).toString("utf8"));
  if (!keys.STORAGE_ENCRYPTION_KEY) {
    throw new BackupKeyError("This backup holds no key for its accounts.");
  }
  return { sqlite: plain.subarray(4 + n), keys };
}

/** server.env text with the given key settings in place of the same names; other lines stay. */
export function mergeKeyLines(existing: string, keys: Record<string, string>): string {
  const names = Object.keys(keys);
  const left = existing.split("\n").filter(
    (l) =>
      !names.includes(
        l
          .split("=")[0]
          .trim()
          .replace(/^export\s+/, "")
      )
  );
  while (left.length && left[left.length - 1].trim() === "") left.pop();
  return [...left, ...Object.entries(keys).map(([k, v]) => `${k}=${v}`), ""].join("\n");
}

type Rows = { prepare(sql: string): { all(...p: unknown[]): unknown[] } };
const SECRET_COLUMNS = ["api_key", "access_token", "refresh_token", "id_token"];

/**
 * How many accounts of an opened database cannot be opened with `secret` (a STORAGE_ENCRYPTION_KEY):
 * an account with a stored encrypted value that does not decrypt with it. Counts only; no value
 * is returned or printed.
 */
export function countUnreadableAccounts(
  db: Rows,
  secret: string | undefined,
  extraKeys: Buffer[] = []
): { total: number; unreadable: number } {
  const rows = db.prepare("SELECT * FROM provider_connections").all() as Record<string, unknown>[];
  const opens = makeOpenCheck(secret, extraKeys);
  let unreadable = 0;
  for (const row of rows) {
    if (SECRET_COLUMNS.some((c) => !opens(row[c]))) unreadable++;
  }
  return { total: rows.length, unreadable };
}

/** The key settings out of NAME=value lines; other names are left out. */
function parseKeyLines(text: string): Record<string, string> {
  const keys: Record<string, string> = {};
  for (const line of text.split("\n")) {
    const eq = line.indexOf("=");
    const name = eq > 0 ? line.slice(0, eq).trim() : "";
    const value = eq > 0 ? line.slice(eq + 1).trim() : "";
    // A value with a line break could not be one line of server.env.
    if ((KEY_NAMES as readonly string[]).includes(name) && value && !/[\r\n]/.test(value)) {
      keys[name] = value;
    }
  }
  return keys;
}

/**
 * The key file beside a database backup: `<backup>.sqlite-key`. The backup list and its clean-up
 * treat it as part of that backup (like -wal and -shm), so it is listed never and removed with it.
 */
export const KEY_FILE_SUFFIX = "-key";

/** Writes the running key settings beside a backup copy, mode 600. False when there is no key. */
export function writeKeyFileBeside(backupFile: string, env: NodeJS.ProcessEnv = process.env) {
  const lines = keyLinesFromEnv(env);
  if (!lines.includes("STORAGE_ENCRYPTION_KEY=")) return false;
  fs.writeFileSync(backupFile + KEY_FILE_SUFFIX, lines + "\n", { mode: 0o600, flag: "wx" });
  return true;
}

/**
 * The key settings kept beside the backup `name` in `backupDir`, or null when there is no usable
 * key file. The name must be a plain backup name and the file must stay inside the folder.
 */
export function readKeyFileBeside(backupDir: string, name: string): Record<string, string> | null {
  if (!/^db_[A-Za-z0-9_.-]+\.sqlite$/.test(name)) return null;
  const root = path.resolve(backupDir);
  const file = path.resolve(root, name + KEY_FILE_SUFFIX);
  if (!file.startsWith(root + path.sep)) return null;
  if (!fs.existsSync(file)) return null;
  const keys = parseKeyLines(fs.readFileSync(file, "utf8"));
  return keys.STORAGE_ENCRYPTION_KEY ? keys : null;
}

/** One value of server.env, read as the start-up does (a value in quotes loses its quotes). */
function serverEnvValue(dataDir: string, name: string): string | undefined {
  const file = path.join(dataDir, "server.env");
  if (!fs.existsSync(file)) return undefined;
  let found: string | undefined;
  for (const raw of fs.readFileSync(file, "utf8").split(/\r?\n/)) {
    const line = raw.trim();
    const eq = line.indexOf("=");
    if (!line || line.startsWith("#") || eq < 1 || line.slice(0, eq).trim() !== name) continue;
    let v = line.slice(eq + 1).trim();
    if (v.length >= 2 && (v[0] === '"' || v[0] === "'") && v[v.length - 1] === v[0]) {
      v = v.slice(1, -1);
    }
    found = v;
  }
  return found;
}

/**
 * The key settings that this gateway takes from somewhere that wins over server.env at the next
 * start (a .env file or the process environment): the running value is not the one server.env
 * holds. A key written to server.env would not be used after a restart there.
 */
export function keysSetOutsideServerEnv(
  dataDir: string,
  names: string[],
  env: NodeJS.ProcessEnv = process.env
): string[] {
  return names.filter((n) => {
    const running = env[n]?.trim();
    return !!running && running !== serverEnvValue(dataDir, n);
  });
}

/** The words for a refusal because of keysSetOutsideServerEnv. */
export function keySourceRefusal(names: string[]): string {
  return (
    `This gateway takes ${names.join(" and ")} from a .env file or from its environment ` +
    `(for example the site settings of a hosting panel), not from server.env in its data folder. ` +
    `That setting wins at every start, so the key in this backup would be lost at the next restart. ` +
    `Nothing was changed. Move ${names.join(" and ")} from there into server.env in the data folder, ` +
    `restart the gateway, and try again.`
  );
}

/**
 * Puts key settings in force: server.env (mode 600, written beside itself and renamed; a server.env
 * that is a link is written through the link), then this process. Other lines of server.env stay.
 */
export function putKeysInForce(dataDir: string, keys: Record<string, string>) {
  let envFile = path.join(dataDir, "server.env");
  if (fs.existsSync(envFile)) envFile = fs.realpathSync(envFile);
  const existing = fs.existsSync(envFile) ? fs.readFileSync(envFile, "utf8") : "";
  const tmpEnv = `${envFile}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmpEnv, mergeKeyLines(existing, keys), { mode: 0o600, flag: "wx" });
  fs.renameSync(tmpEnv, envFile);
  for (const [k, v] of Object.entries(keys)) process.env[k] = v;
  resetEncryptionKeyCache();
}
