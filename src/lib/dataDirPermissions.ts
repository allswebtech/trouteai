/**
 * The data folder holds the accounts' tokens (the database), the logs and the backups: only the
 * user the gateway runs as may read it. Files the process creates get mode 0600 and folders 0700
 * (umask 077), and the data folder itself is made 0700, also an existing one, when this user owns
 * it. Never fails the start. Windows has no such modes: left as it is there.
 */
import fs from "node:fs";
import { runtimePlatform } from "@/shared/utils/runtimePlatform";

export type DataDirSecurity = {
  skipped?: "windows";
  umaskSet: boolean;
  created: boolean;
  tightened: boolean;
};

export function secureDataDir(dir: string): DataDirSecurity {
  const result: DataDirSecurity = { umaskSet: false, created: false, tightened: false };
  if (runtimePlatform() === "win32") return { ...result, skipped: "windows" };
  try {
    process.umask(0o077);
    result.umaskSet = true;
  } catch {
    // a worker thread may not set the umask; the folder mode below still applies
  }
  try {
    if (!fs.existsSync(dir)) {
      fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
      result.created = true;
    }
    const st = fs.statSync(dir);
    const owner = typeof process.getuid === "function" ? process.getuid() : -1;
    if (st.isDirectory() && st.uid === owner && (st.mode & 0o077) !== 0) {
      fs.chmodSync(dir, 0o700);
      result.tightened = true;
    }
  } catch {
    // not ours or not writable: the start goes on, the database step reports a real problem
  }
  return result;
}
