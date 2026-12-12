/**
 * Which process listens on a local port. The local Headroom proxy (src/lib/headroom/process.ts)
 * uses it to find the pid of a proxy it did not start itself, so it can stop that one too.
 *
 * Each probe runs a system tool without a shell (the port is a number argument) and reads its
 * output; a missing tool, a non-match or a timeout gives null and the next probe is tried.
 */

import { spawn } from "node:child_process";
import { runtimePlatform } from "@/shared/utils/runtimePlatform";

const PID_RESOLVE_TIMEOUT_MS = 2_000;

/** `lsof -t` prints one pid per line and nothing else. */
export function parseLsofPid(stdout: string): number | null {
  const firstLine = stdout
    .split("\n")
    .map((line) => line.trim())
    .find((line) => line.length > 0);
  const parsed = firstLine ? Number.parseInt(firstLine, 10) : Number.NaN;
  return Number.isFinite(parsed) ? parsed : null;
}

/**
 * `ss -tlnp 'sport = :PORT'` carries the pid inside the process column:
 *
 *   LISTEN 0 511 127.0.0.1:20017 0.0.0.0:* users:(("node",pid=596922,fd=18))
 *
 * The filter is applied by `ss` itself, so any `pid=` on any line belongs to
 * the requested port.
 */
export function parseSsPid(stdout: string): number | null {
  const match = /\bpid=(\d+)/.exec(stdout);
  const parsed = match ? Number.parseInt(match[1], 10) : Number.NaN;
  return Number.isFinite(parsed) ? parsed : null;
}

/**
 * `netstat -tlnp` cannot filter by port, so the port is matched here:
 *
 *   tcp 0 0 127.0.0.1:20017 0.0.0.0:* LISTEN 596922/node
 *
 * Matching on the local-address column keeps a foreign address that happens to
 * end in the same number from being read as a listener.
 */
export function parseNetstatPid(stdout: string, port: number): number | null {
  for (const line of stdout.split("\n")) {
    const columns = line.trim().split(/\s+/);
    // Linux: proto recv-q send-q local-address foreign-address state pid/program
    if (columns.length < 7 || columns[5] !== "LISTEN") continue;
    const linuxAddress = columns[3].endsWith(`:${port}`);
    const macAddress = columns[3].endsWith(`.${port}`);
    if (!linuxAddress && !macAddress) continue;

    if (linuxAddress) {
      const linuxPid = Number.parseInt(columns[6], 10);
      if (Number.isFinite(linuxPid)) return linuxPid;
    }

    // macOS `netstat -anv -p tcp` appends a `process:pid` column after
    // the socket counters. Process names may contain spaces, so scan instead
    // of relying on one fixed column index.
    for (const column of columns.slice(6)) {
      const match = /:(\d+)$/.exec(column);
      if (match) return Number.parseInt(match[1], 10);
    }
  }
  return null;
}

/**
 * Windows `netstat -ano` carries the pid in its own last column:
 *
 *   Proto  Local Address          Foreign Address        State           PID
 *   TCP    0.0.0.0:20017          0.0.0.0:0              LISTENING       12345
 *   TCP    [::]:20017             [::]:0                 LISTENING       12345
 *
 * Only TCP LISTENING rows carry a pid (UDP rows have no state column at all).
 * The local address is matched on `:<port>`: the `:` anchor keeps a port that
 * merely shares a suffix (17 against 20017) or a foreign address ending in the
 * same digits from being read as the listener.
 */
export function parseWindowsNetstatPid(stdout: string, port: number): number | null {
  for (const line of stdout.split("\n")) {
    const columns = line.trim().split(/\s+/);
    // proto local-address foreign-address state pid
    if (columns.length < 5) continue;
    if (columns[3].toUpperCase() !== "LISTENING") continue;
    if (!columns[1].endsWith(`:${port}`)) continue;
    const pid = Number.parseInt(columns[columns.length - 1], 10);
    if (Number.isFinite(pid)) return pid;
  }
  return null;
}

/**
 * Ways to ask the OS which process holds a port, in preference order.
 *
 * `lsof` stays first because it is the most direct, but it is absent from slim
 * container images, and a missing binary is indistinguishable from a free port
 * once `spawn` has turned ENOENT into a null. `ss` ships with iproute2 and
 * `netstat` with net-tools, so between the three there is normally something
 * to ask on any host.
 *
 * The Windows `netstat -ano` probe runs last: on Windows the earlier probes
 * fail fast (lsof/ss do not exist; the net-tools flags are rejected by the
 * Windows netstat), while on Unix `netstat -ano` either errors out or prints
 * the Linux/macOS row shapes the Windows parser never matches (LISTEN against
 * LISTENING), so it gives null instead of a false pid.
 */
export const PID_PROBES: ReadonlyArray<{
  command: string;
  args: (port: number) => string[];
  parse: (stdout: string, port: number) => number | null;
}> = [
  // Listeners only. A bare `lsof -ti :PORT` also returns every client connected to the port (a
  // browser tab on the dashboard, a port forward, an SSH tunnel), and stopping that pid would
  // stop the client instead of the proxy.
  {
    command: "lsof",
    args: (port) => ["-nP", "-t", `-iTCP:${port}`, "-sTCP:LISTEN"],
    parse: (stdout) => parseLsofPid(stdout),
  },
  {
    command: "ss",
    args: (port) => ["-tlnp", `sport = :${port}`],
    parse: (stdout) => parseSsPid(stdout),
  },
  {
    command: "netstat",
    // Read at run time: a process.platform literal can be folded to the build machine's
    // platform in the built app, which would drop the macOS branch on a Mac.
    args: () => (runtimePlatform() === "darwin" ? ["-anv", "-p", "tcp"] : ["-tlnp"]),
    parse: parseNetstatPid,
  },
  {
    command: "netstat",
    args: () => ["-ano"],
    parse: parseWindowsNetstatPid,
  },
];

/** Run one probe, resolving null on a missing binary, a non-match or a timeout. */
function runPidProbe(
  probe: (typeof PID_PROBES)[number],
  port: number,
  timeoutMs: number
): Promise<number | null> {
  return new Promise((resolve) => {
    if (timeoutMs <= 0) {
      resolve(null);
      return;
    }

    const proc = spawn(probe.command, probe.args(port));
    let output = "";
    let settled = false;

    const finish = (value: number | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timeout);
      resolve(value);
    };

    const timeout = setTimeout(() => {
      proc.kill();
      finish(null);
    }, timeoutMs);

    proc.stdout?.on("data", (chunk: Buffer) => {
      output += chunk.toString("utf8");
    });
    // ENOENT when the binary is not installed: fall through to the next probe.
    proc.on("error", () => finish(null));
    proc.on("close", () => finish(probe.parse(output, port)));
  });
}

/**
 * Resolve the pid of whatever process is listening on `port`, if any. Returns null when nothing
 * is found or the lookup fails or times out (best effort).
 *
 * Tries `lsof`, then `ss`, then `netstat`, then the Windows `netstat -ano` shape, so a host
 * missing any one of them (a stock Windows host has none of the Unix tools) still reports a
 * real pid. The probes share the caller's timeout budget.
 */
export async function resolvePortPid(
  port: number,
  timeoutMs = PID_RESOLVE_TIMEOUT_MS
): Promise<number | null> {
  const deadline = Date.now() + timeoutMs;

  for (const probe of PID_PROBES) {
    const pid = await runPidProbe(probe, port, deadline - Date.now());
    if (pid !== null) return pid;
  }

  return null;
}
