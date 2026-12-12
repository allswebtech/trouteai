// A Kiro token refresh through a proxy keeps its answer, even when the proxy's reachability
// probe says "unreachable" while the refresh is still in flight. The answer may carry a rotated
// refresh token: dropping it for a fast-fail error would lose that token for good. Every refresh
// call (social, AWS SSO OIDC, the client re-registration and its retry, external IdP) runs as a
// committed request, without the probe race. The control at the end shows the race is real: the
// same slow answer through a plain proxied run fails fast with PROXY_UNREACHABLE.
// Fake tokens only, offline (fetch is replaced, the proxy is a closed local port). Run from the
// repository root:
//   sh tests/checks/run.sh check-kiro-refresh-committed.mts
import { createServer } from "node:net";
// Loaded before fetch is replaced below: these modules wrap fetch for proxies when they load.
import { refreshKiroToken } from "../../open-sse/services/tokenRefresh/providers/kiro.ts";
import { runWithProxyContext } from "../../open-sse/utils/proxyFetch.ts";

const write = (line: string) => process.stdout.write(line + "\n");
for (const k of ["log", "info", "warn", "debug", "error"] as const) console[k] = () => {};
let failed = 0;
const check = (name: string, ok: boolean, detail = "") => {
  if (!ok) failed++;
  write(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`);
};

// A local port nobody listens on: the probe's TCP connect is refused at once.
const closedPort = await new Promise<number>((resolve, reject) => {
  const server = createServer();
  server.once("error", reject);
  server.listen(0, "127.0.0.1", () => {
    const { port } = server.address() as { port: number };
    server.close(() => resolve(port));
  });
});
const PROXY = `http://127.0.0.1:${closedPort}`;
// Slower than the refused probe, so the probe always settles first.
const ANSWER_DELAY_MS = 250;

type Answer = { status: number; body: unknown };
let answers: Answer[] = [];
let urls: string[] = [];
globalThis.fetch = (async (input: string | URL | Request) => {
  urls.push(String(input instanceof Request ? input.url : input));
  const next = answers.shift() ?? { status: 500, body: { error: "no answer left" } };
  await new Promise((r) => setTimeout(r, ANSWER_DELAY_MS));
  return new Response(JSON.stringify(next.body), {
    status: next.status,
    headers: { "content-type": "application/json" },
  });
}) as typeof fetch;

const ok = (refreshToken: string) => ({
  status: 200,
  body: { accessToken: "fake-access", refreshToken, expiresIn: 3600 },
});
const run = async (name: string, data: Record<string, unknown>, given: Answer[]) => {
  answers = given;
  urls = [];
  try {
    return { result: await refreshKiroToken("fake-old-refresh", data, null, PROXY), error: null };
  } catch (e) {
    return { result: null, error: e as Error & { code?: string } };
  } finally {
    if (answers.length) write(`  (${name}: ${answers.length} answers not asked for)`);
  }
};
const detail = (r: Awaited<ReturnType<typeof run>>) =>
  r.error ? `threw ${r.error.code || r.error.message}` : JSON.stringify(r.result);

{
  const r = await run("social", { authMethod: "social" }, [ok("fake-rotated-social")]);
  check(
    "social refresh: the rotated refresh token comes back",
    r.result?.refreshToken === "fake-rotated-social" && urls.length === 1,
    detail(r)
  );
}
{
  const r = await run(
    "oidc",
    { authMethod: "builder-id", clientId: "fake-client", clientSecret: "fake-secret" },
    [ok("fake-rotated-oidc")]
  );
  check(
    "AWS SSO OIDC refresh: the rotated refresh token comes back",
    r.result?.refreshToken === "fake-rotated-oidc" &&
      urls.length === 1 &&
      urls[0] === "https://oidc.us-east-1.amazonaws.com/token",
    detail(r)
  );
}
{
  const r = await run(
    "re-register",
    { authMethod: "idc", clientId: "fake-client", clientSecret: "fake-secret" },
    [
      { status: 400, body: { __type: "InvalidClientException" } },
      {
        status: 200,
        body: { clientId: "fake-new-client", clientSecret: "fake-new-secret" },
      },
      ok("fake-rotated-retry"),
    ]
  );
  check(
    "OIDC client re-registration and retry: the new client and rotated token come back",
    r.result?.refreshToken === "fake-rotated-retry" &&
      r.result?._newClientId === "fake-new-client" &&
      urls.length === 3 &&
      urls[1] === "https://oidc.us-east-1.amazonaws.com/client/register",
    detail(r)
  );
}
{
  const r = await run(
    "external idp",
    {
      authMethod: "external_idp",
      clientId: "fake-idp-client",
      tokenEndpoint: "https://login.microsoftonline.com/fake-tenant/oauth2/v2.0/token",
      scope: "fake-scope offline_access",
    },
    [
      {
        status: 200,
        body: {
          access_token: "fake-access",
          refresh_token: "fake-rotated-idp",
          expires_in: 3600,
        },
      },
    ]
  );
  check(
    "external IdP refresh: the rotated refresh token comes back",
    r.result?.refreshToken === "fake-rotated-idp" && urls.length === 1,
    detail(r)
  );
}

// Control: the same slow answer through a plain proxied run is dropped for the fast-fail error.
// Without this, the cases above could pass only because no probe ran.
{
  answers = [ok("fake-dropped")];
  urls = [];
  let code = "";
  try {
    await runWithProxyContext(PROXY, () => fetch("https://example.invalid/token"));
  } catch (e) {
    code = String((e as { code?: string }).code || (e as Error).message);
  }
  check(
    "control: a plain proxied run with the same slow answer fails fast",
    code === "PROXY_UNREACHABLE",
    code || "it kept the answer"
  );
}

write(failed ? `\n${failed} FAILED` : "\nall passed");
process.exit(failed ? 1 : 0);
