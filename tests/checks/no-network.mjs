// Loaded into every check by run.sh (node --import): a check runs offline. Every socket connect and
// DNS lookup to an address that is not this computer is refused, and named on stderr and in
// $NO_NETWORK_LOG when that is set, so a check that would reach the internet fails loudly instead.
import net from "node:net";
import dns from "node:dns";
import fs from "node:fs";

const isLocal = (host) =>
  !host ||
  host === "localhost" ||
  host === "::1" ||
  host === "::" ||
  host === "0.0.0.0" ||
  /^127\./.test(host) ||
  /^::ffff:127\./.test(host);

function refuse(kind, host) {
  const line = `no-network: ${kind} ${host} refused (${process.argv[1] || "?"})`;
  process.stderr.write(line + "\n");
  if (process.env.NO_NETWORK_LOG) {
    try {
      fs.appendFileSync(process.env.NO_NETWORK_LOG, line + "\n");
    } catch {}
  }
  return Object.assign(new Error(`checks run offline: ${host}`), { code: "ENOTFOUND" });
}

const connect = net.Socket.prototype.connect;
net.Socket.prototype.connect = function (...args) {
  const first = args[0];
  if (first && typeof first === "object") {
    if (!first.path && !isLocal(first.host)) throw refuse("connect", first.host);
  } else if (typeof first !== "string" || !Number.isNaN(Number(first))) {
    const host = typeof args[1] === "string" ? args[1] : undefined;
    if (!isLocal(host)) throw refuse("connect", host);
  }
  return connect.apply(this, args);
};

const lookup = dns.lookup;
dns.lookup = function (host, ...rest) {
  if (isLocal(host)) return lookup.call(this, host, ...rest);
  const callback = rest.pop();
  const error = refuse("dns", host);
  process.nextTick(() => callback(error));
};
const lookupPromise = dns.promises.lookup;
dns.promises.lookup = async (host, ...rest) => {
  if (isLocal(host)) return lookupPromise(host, ...rest);
  throw refuse("dns", host);
};
