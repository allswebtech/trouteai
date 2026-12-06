// The address guard of proxy subscriptions (src/lib/proxySubscription/fetchGuard.ts).
// TRouteAI fetches a subscription URL on the server and follows one redirect; both the URL
// and the redirect target pass this guard, and a hostname's DNS answers pass it too. An IPv4
// address written as IPv6 (::ffff:127.0.0.1, which URL parsing turns into ::ffff:7f00:1)
// reaches the same IPv4 service, so it must be refused like the IPv4 form. Public addresses
// stay allowed. Only a listener on this machine is used. Run from the repository root:
//   sh tests/checks/run.sh check-w2-subscription-guard.mts
import { createServer } from "node:http";
import {
  isAnyResolvedAddressBlocked,
  isSubscriptionFetchUrlAllowed,
} from "../../src/lib/proxySubscription/fetchGuard.ts";

let failed = 0;
function check(name: string, ok: boolean, detail = "") {
  if (!ok) failed++;
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`);
}

const refused: string[] = [
  "http://127.0.0.1:9/",
  "http://[::1]:9/",
  "http://[::ffff:127.0.0.1]:9/",
  "http://[::ffff:7f00:1]:9/",
  "http://[::ffff:169.254.169.254]/latest/meta-data/",
  "http://[0:0:0:0:0:ffff:10.0.0.1]/",
  "http://[::ffff:192.168.1.10]/",
  "http://[::ffff:0.0.0.0]/",
];
for (const url of refused) {
  check(`${url} is refused`, isSubscriptionFetchUrlAllowed(url) === false);
}

const allowed: string[] = [
  "https://example.com/sub",
  "http://8.8.8.8/sub",
  "http://[::ffff:8.8.8.8]/sub",
  "http://[2001:4860:4860::8888]/sub",
];
for (const url of allowed) {
  check(`${url} stays allowed`, isSubscriptionFetchUrlAllowed(url) === true);
}

check(
  "a DNS answer ::ffff:127.0.0.1 is blocked",
  isAnyResolvedAddressBlocked([{ address: "::ffff:127.0.0.1", family: 6 }]) === true
);
check(
  "a DNS answer ::ffff:a9fe:a9fe is blocked",
  isAnyResolvedAddressBlocked([{ address: "::ffff:a9fe:a9fe", family: 6 }]) === true
);
check(
  "a DNS answer ::ffff:8.8.8.8 is not blocked",
  isAnyResolvedAddressBlocked([{ address: "::ffff:8.8.8.8", family: 6 }]) === false
);
check(
  "a public IPv4 and IPv6 answer is not blocked",
  isAnyResolvedAddressBlocked([
    { address: "93.184.216.34", family: 4 },
    { address: "2606:2800:220:1:248:1893:25c8:1946", family: 6 },
  ]) === false
);

// Why it matters: the IPv6 form of 127.0.0.1 opens a connection to an IPv4 listener here.
const server = createServer((_req, res) => res.end("inside"));
await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
const port = (server.address() as { port: number }).port;
let reached = "not reached";
try {
  const res = await fetch(`http://[::ffff:127.0.0.1]:${port}/`, {
    signal: AbortSignal.timeout(5000),
  });
  reached = await res.text();
} catch (err) {
  reached = `error: ${(err as Error).message}`;
}
server.close();
console.log(`INFO  fetch of the IPv6 form of 127.0.0.1 answered: ${reached}`);

process.exit(failed > 0 ? 1 : 0);
