// The Embedding and WebFetch example cards (Dashboard > Media providers) run with the dashboard
// session and no key (see check-w2-media-run.mts). Their routes checked only for a key, so with
// REQUIRE_API_KEY on they answered 401 "Authentication required" to the signed-in page. They now
// use the shared client route check (src/shared/utils/clientApiRouteAuth.ts), as images do: a valid
// key or a dashboard session. No session and no key, or a wrong key, is still refused.
// In-process, no server, no network. Run from the repository root:
//   sh tests/checks/run.sh check-should-media-session-routes.mts
import { randomUUID } from "node:crypto";

for (const k of ["log", "info", "warn", "debug", "error"] as const) console[k] = () => {};
let failed = 0;
const check = (name: string, ok: boolean, detail = "") => {
  if (!ok) failed++;
  process.stdout.write(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}\n`);
};

process.env.JWT_SECRET = "made-up-" + randomUUID();
process.env.API_KEY_SECRET ||= "made-up-" + "check-secret-" + randomUUID();
process.env.REQUIRE_API_KEY = "true";
delete process.env.INITIAL_PASSWORD;

const { signDashboardSession } = await import("../../src/server/auth/dashboardSession.ts");
const embeddings = await import("../../src/app/api/v1/embeddings/route.ts");
const webFetch = await import("../../src/app/api/v1/web/fetch/route.ts");
const session = await signDashboardSession();

async function call(
  post: (req: Request, ctx?: unknown) => Promise<Response>,
  p: string,
  body: unknown,
  headers: Record<string, string>
) {
  const res = await post(
    new Request(`http://localhost${p}`, {
      method: "POST",
      headers: { "content-type": "application/json", ...headers },
      body: JSON.stringify(body),
    }),
    {}
  );
  return { status: res.status, text: await res.text() };
}

const routes = [
  ["embeddings", embeddings.POST, "/api/v1/embeddings", { model: "no-such/embed", input: "hi" }],
  ["web fetch", webFetch.POST, "/api/v1/web/fetch", { url: "https://example.com/", provider: "firecrawl" }],
] as const;

for (const [name, post, p, body] of routes) {
  const signedIn = await call(post as never, p, body, { cookie: `auth_token=${session}` });
  check(
    `${name}: the dashboard session without a key passes the sign-in check`,
    signedIn.status !== 401,
    `${signedIn.status} ${signedIn.text.slice(0, 120)}`
  );
  const anonymous = await call(post as never, p, body, {});
  check(
    `${name}: no session and no key is still 401`,
    anonymous.status === 401,
    `${anonymous.status} ${anonymous.text.slice(0, 120)}`
  );
  const badKey = await call(post as never, p, body, { authorization: "Bearer made-up-not-a-key" });
  check(
    `${name}: a wrong key is still 401`,
    badKey.status === 401,
    `${badKey.status} ${badKey.text.slice(0, 120)}`
  );
}
process.exit(failed ? 1 : 0);
