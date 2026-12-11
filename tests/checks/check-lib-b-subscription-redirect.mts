// A proxy subscription is fetched on the server, so its link must not reach this computer or the
// LAN: loopback is where TRouteAI's loopback-trusted routes listen. Through the subscription
// service (createSubscription, syncSubscription): a public link that redirects to 127.0.0.1 or
// to its IPv6 form, a link to 127.0.0.1 itself, and a hostname whose DNS answer is loopback
// (localhost) are all refused, and the local listener is never reached. A public link that
// redirects to another public address is still followed. fetch is replaced for the public
// addresses (offline); the loopback listener is real. Run from the repository root:
//   sh tests/checks/run.sh check-lib-b-subscription-redirect.mts
import { createServer } from "node:http";
import { createSubscription, syncSubscription } from "../../src/lib/proxySubscription/subscriptionService.ts";

const write = (line: string) => process.stdout.write(line + "\n");
for (const k of ["log", "info", "warn", "debug", "error"] as const) console[k] = () => {};

let failed = 0;
const check = (name: string, ok: boolean, detail = "") => {
  if (!ok) failed++;
  write(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`);
};

let localHits = 0;
const server = createServer((_req, res) => {
  localHits++;
  res.end("inside");
});
await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
const port = (server.address() as { port: number }).port;

const PUBLIC = "http://93.184.216.34";
const PUBLIC_2 = "http://93.184.216.35";
const redirects: Record<string, string> = {
  [`${PUBLIC}/to-loopback`]: `http://127.0.0.1:${port}/`,
  [`${PUBLIC}/to-mapped`]: `http://[::ffff:127.0.0.1]:${port}/`,
  [`${PUBLIC}/to-lan`]: "http://192.168.1.10/sub",
  [`${PUBLIC}/to-public`]: `${PUBLIC_2}/sub`,
};
const publicSeen: string[] = [];
const realFetch = globalThis.fetch;
globalThis.fetch = (async (input: unknown, init?: RequestInit) => {
  const url = String(input instanceof Request ? input.url : input);
  if (url.startsWith(PUBLIC) || url.startsWith(PUBLIC_2)) {
    publicSeen.push(url);
    const to = redirects[url];
    if (to) return new Response(null, { status: 302, headers: { location: to } });
    return new Response("not a subscription", { status: 200 });
  }
  if (url.startsWith("http://192.168.")) {
    publicSeen.push(url);
    return new Response("lan", { status: 200 });
  }
  return realFetch(input as RequestInfo, init);
}) as typeof fetch;

async function sync(url: string) {
  const sub = await createSubscription({ name: `s-${url}`, url, enabled: false });
  return syncSubscription(sub.id);
}

for (const path of ["to-loopback", "to-mapped"]) {
  localHits = 0;
  const res = await sync(`${PUBLIC}/${path}`);
  check(
    `a public link redirecting ${path} is refused`,
    res.status === "error" && /not allowed|blocked/i.test(String(res.error)),
    `${res.status}: ${res.error}`
  );
  check(`a public link redirecting ${path} never reaches the local listener`, localHits === 0, `hits ${localHits}`);
}

{
  publicSeen.length = 0;
  const res = await sync(`${PUBLIC}/to-lan`);
  check(
    "a public link redirecting to a LAN address is refused before the second request",
    res.status === "error" && !publicSeen.some((u) => u.startsWith("http://192.168.")),
    `${res.status}: ${res.error}; seen ${publicSeen.join(" ")}`
  );
}

{
  localHits = 0;
  const res = await sync(`http://127.0.0.1:${port}/`);
  check("a link to 127.0.0.1 is refused", res.status === "error" && localHits === 0, `${res.status}: ${res.error}`);
}

{
  localHits = 0;
  const res = await sync(`http://localhost:${port}/`);
  check(
    "a hostname whose DNS answer is loopback is refused",
    res.status === "error" && /blocked/i.test(String(res.error)) && localHits === 0,
    `${res.status}: ${res.error}`
  );
}

{
  publicSeen.length = 0;
  await sync(`${PUBLIC}/to-public`);
  check(
    "a public link redirecting to another public address is followed",
    publicSeen.includes(`${PUBLIC_2}/sub`),
    publicSeen.join(" ")
  );
}

server.close();
globalThis.fetch = realFetch;
process.exit(failed > 0 ? 1 : 0);
