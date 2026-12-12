// The Trae sign-in return page (GET /authorize) runs before any sign-in and stores a provider
// connection from its query string. Only the computer that runs TRouteAI may do that: a caller
// from the network or through a tunnel is refused and nothing is stored. In-process, no network.
// Run from the repository root:
//   DATA_DIR=$(mktemp -d) npx tsx --tsconfig tsconfig.json tests/checks/check-g7-authorize.mts
import { randomUUID } from "node:crypto";
import { createTraeLoginState } from "../../src/lib/oauth/traeLoginState.ts";

const write = (line: string) => process.stdout.write(line + "\n");
for (const k of ["log", "info", "warn", "debug", "error"] as const) console[k] = () => {};
let failed = 0;
const check = (name: string, ok: boolean, detail = "") => {
  if (!ok) failed++;
  write(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`);
};

const token = randomUUID();
process.env.TROUTEAI_PEER_STAMP_TOKEN = token;

const { GET } = await import("../../src/app/authorize/route.ts");
const { getProviderConnections } = await import("../../src/lib/db/providers.ts");

const traeCount = async () =>
  ((await getProviderConnections({ provider: "trae" })) as any[]).length;

// Every call carries a login state the dashboard really issued, so a refusal below comes from
// the loopback rule and not from an unknown state.
const callbackUrl = (n: number, state: string) => {
  const q = new URLSearchParams({
    userJwt: JSON.stringify({
      Token: "made-up-" + "trae-" + n,
      RefreshToken: "made-up-" + "r-" + n,
    }),
    userInfo: JSON.stringify({ UserID: "u" + n }),
    loginTraceID: state,
  });
  return `http://127.0.0.1:20140/authorize?${q}`;
};

const ask = async (n: number, headers: Record<string, string>) => {
  const state = createTraeLoginState();
  const res = await GET(new Request(callbackUrl(n, state), { headers }));
  return { status: res.status, text: await res.text(), state };
};

const stamp = (ip: string, viaProxy: boolean) => ({
  "x-trouteai-peer-ip": `${token}|${ip}`,
  "x-trouteai-via-proxy": `${token}|${viaProxy ? "1" : "0"}`,
});

let before = await traeCount();
let r = await ask(1, stamp("203.0.113.7", false));
check("a caller from the internet stores no connection", (await traeCount()) === before);
check(
  "a caller from the internet is told it failed",
  r.text.includes("failed"),
  r.text.slice(0, 120)
);

before = await traeCount();
r = await ask(2, stamp("192.168.1.20", false));
check("a caller from the local network stores no connection", (await traeCount()) === before);

before = await traeCount();
r = await ask(3, stamp("127.0.0.1", true));
check(
  "a loopback socket that is a proxy or tunnel stores no connection",
  (await traeCount()) === before
);

before = await traeCount();
r = await ask(4, { "x-trouteai-peer-ip": `not-the-token|127.0.0.1`, host: "127.0.0.1:20140" });
check("a forged stamp with a loopback Host stores no connection", (await traeCount()) === before);

before = await traeCount();
r = await ask(5, {});
check("a request with no stamp at all stores no connection", (await traeCount()) === before);

before = await traeCount();
r = await ask(6, stamp("127.0.0.1", false));
check(
  "the popup on this computer still stores its connection",
  (await traeCount()) === before + 1 && r.text.includes("✓"),
  r.text.slice(0, 120)
);
check("the success page carries the trace id back", r.text.includes(r.state));

before = await traeCount();
r = await ask(7, stamp("::1", false));
check("the IPv6 loopback still stores its connection", (await traeCount()) === before + 1);

write(failed ? `${failed} failed` : "all passed");
process.exit(failed ? 1 : 0);
