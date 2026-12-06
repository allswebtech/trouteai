// The devices of an API key (open-sse/services/deviceTracker.ts, shown at
// GET /api/keys/[id]/devices). The address of a device is the client address the authz pipeline
// stamps (x-trouteai-client-ip: the real TCP peer, or the forwarded client behind a proxy that
// TROUTEAI_TRUST_PROXY trusts). A caller writes X-Forwarded-For, X-Real-IP and CF-Connecting-IP
// itself, so with a stamp they must not make one client look like many devices. Without a
// stamp (a path with no socket) the forwarding headers are still read, as before.
// Run from the repository root:
//   sh tests/checks/run.sh check-w2-device-ip.mts
for (const level of ["log", "info", "debug", "warn"] as const) console[level] = () => {};

const device = await import("../../open-sse/services/deviceTracker.ts");

let failed = 0;
function check(name: string, ok: boolean, detail = "") {
  if (!ok) failed++;
  process.stdout.write(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}\n`);
}

{
  device.clearDeviceTracker();
  const keyId = "key-stamped";
  for (const forged of ["203.0.113.1", "203.0.113.2", "198.51.100.7"]) {
    const headers = new Headers({
      "x-trouteai-client-ip": "192.0.2.10",
      "x-forwarded-for": forged,
      "cf-connecting-ip": forged,
    });
    device.trackDevice(keyId, device.extractIpFromHeaders(headers), "same-client");
  }
  const rows = device.getDeviceDetails(keyId);
  check(
    "one client with three forged forwarding headers is one device at its stamped address",
    rows.length === 1 && rows[0].ip === "192.0.x.x",
    JSON.stringify(rows)
  );
}

{
  device.clearDeviceTracker();
  const plain = { "x-trouteai-client-ip": "192.0.2.20", "x-real-ip": "203.0.113.9" };
  check(
    "the stamp is read from a plain header object too (the chat handler passes one)",
    device.extractIpFromHeaders(plain) === "192.0.2.20",
    device.extractIpFromHeaders(plain)
  );
}

{
  const headers = new Headers({ "x-forwarded-for": "203.0.113.5, 10.0.0.1" });
  check(
    "no stamp: the first forwarded address is read, as before",
    device.extractIpFromHeaders(headers) === "203.0.113.5",
    device.extractIpFromHeaders(headers)
  );
  check(
    "no header at all: unknown, as before",
    device.extractIpFromHeaders(new Headers()) === "unknown"
  );
}

process.exit(failed > 0 ? 1 : 0);
