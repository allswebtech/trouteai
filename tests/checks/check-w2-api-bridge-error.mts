// When the dashboard behind the separate API port (src/lib/apiBridgeServer.ts) does not answer,
// the caller gets a 502 with the error name only. The raw error message ("connect ECONNREFUSED
// 127.0.0.1:<port>") named the dashboard's own address and port to every API caller; the
// project rule is that an error answer never holds a raw error message.
// Ports come from the system; nothing listens on the dashboard port, so every call fails.
//   DATA_DIR=$(mktemp -d) npx tsx --tsconfig tsconfig.json tests/checks/check-w2-api-bridge-error.mts
import http from "node:http";
import net from "node:net";
import type { AddressInfo } from "node:net";

process.on("warning", () => {});
const write = (line: string) => process.stdout.write(line + "\n");
for (const k of ["log", "info", "warn", "debug"] as const) console[k] = () => {};
let failed = 0;
const check = (name: string, ok: boolean, detail = "") => {
  if (!ok) failed++;
  write(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`);
};

const freePort = () =>
  new Promise<number>((resolve, reject) => {
    const s = net.createServer();
    s.once("error", reject);
    s.listen(0, "127.0.0.1", () => {
      const port = (s.address() as AddressInfo).port;
      s.close(() => resolve(port));
    });
  });
const dashboardPort = await freePort();
const apiPort = await freePort();

delete process.env.TROUTEAI_PORT;
process.env.PORT = String(dashboardPort);
process.env.DASHBOARD_PORT = String(dashboardPort);
process.env.API_PORT = String(apiPort);
process.env.API_HOST = "127.0.0.1";

const { initApiBridgeServer } = await import("../../src/lib/apiBridgeServer.ts");
initApiBridgeServer();
for (let i = 0; i < 100 && !globalThis.__trouteaiApiBridgeStarted; i++) {
  await new Promise((r) => setTimeout(r, 50));
}
check("the API bridge listens on its own port", globalThis.__trouteaiApiBridgeStarted === true);

function ask(headers: Record<string, string>) {
  return new Promise<{ status: number; body: string }>((resolve, reject) => {
    const r = http.request(
      { host: "127.0.0.1", port: apiPort, path: "/v1/realtime", method: "GET", headers },
      (res) => {
        let body = "";
        res.setEncoding("utf8");
        res.on("data", (c) => (body += c));
        res.on("end", () => resolve({ status: res.statusCode || 0, body }));
      }
    );
    r.on("upgrade", (_res, socket) => {
      socket.destroy();
      resolve({ status: 101, body: "" });
    });
    r.on("error", reject);
    r.setTimeout(10_000, () => r.destroy(new Error("timeout")));
    r.end();
  });
}

const cases: Array<[string, string, Record<string, string>]> = [
  ["a call", "api_bridge_unavailable", {}],
  ["an upgrade", "api_bridge_upgrade_failed", { connection: "Upgrade", upgrade: "websocket" }],
];
for (const [label, error, headers] of cases) {
  const { status, body } = await ask(headers);
  let parsed: { error?: string; detail?: string } = {};
  try {
    parsed = JSON.parse(body);
  } catch {}
  check(
    `${label} to a stopped dashboard answers 502 ${error}`,
    status === 502 && parsed.error === error,
    `${status} ${body.slice(0, 80)}`
  );
  const leaks = body.includes(String(dashboardPort)) || body.includes("127.0.0.1");
  check(`${label}: the answer does not name the dashboard address`, !leaks, body.slice(0, 120));
}

write(failed ? `${failed} failed` : "all passed");
process.exit(failed ? 1 : 0);
