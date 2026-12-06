// Dashboard sign-in with OIDC (src/app/api/auth/oidc/login and callback). The start sends the
// state the callback checks, a nonce the ID token must carry back, and a PKCE challenge whose
// verifier goes with the code exchange. A whole sign-in against a made-up identity provider
// works; a wrong state, a wrong or missing nonce, a used state or a subject not on the list
// does not, and an empty list lets nobody in. In-process: fetch is replaced, no network.
// Run from the repository root:
//   DATA_DIR=$(mktemp -d) npx tsx --tsconfig tsconfig.json tests/checks/check-w2-oidc-sign-in.mts
import { createHash } from "node:crypto";

const write = (line: string) => process.stdout.write(line + "\n");
for (const k of ["log", "info", "warn", "debug", "error"] as const) console[k] = () => {};
let failed = 0;
const check = (name: string, ok: boolean, detail = "") => {
  if (!ok) failed++;
  write(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`);
};

process.env.JWT_SECRET = "made-up-" + "session-" + "secret-for-checks-only-0123456789";
delete process.env.INITIAL_PASSWORD;

const { generateKeyPair, exportJWK, SignJWT } = await import("jose");
const { updateSettings } = await import("../../src/lib/db/settings.ts");
const loginRoute = await import("../../src/app/api/auth/oidc/login/route.ts");
const callbackRoute = await import("../../src/app/api/auth/oidc/callback/route.ts");

const ISSUER = "https://idp.example.test";
const CLIENT_ID = "trouteai-made-up-client";
const OWNER = "owner@example.test";
await updateSettings({
  oidcEnabled: true,
  oidcIssuer: ISSUER,
  oidcClientId: CLIENT_ID,
  oidcClientSecret: "made-up-" + "client-" + "secret",
  oidcAllowedSubjects: [OWNER],
});

// The made-up identity provider.
const { publicKey, privateKey } = await generateKeyPair("RS256");
const jwk = { ...(await exportJWK(publicKey)), kid: "made-up-key", alg: "RS256", use: "sig" };
let idTokenClaims: Record<string, unknown> = {};
let lastTokenRequest: URLSearchParams | null = null;
const json = (body: unknown) =>
  new Response(JSON.stringify(body), {
    status: 200,
    headers: { "content-type": "application/json" },
  });
globalThis.fetch = (async (input: unknown, init?: RequestInit) => {
  const url = String(input instanceof Request ? input.url : input);
  if (url === `${ISSUER}/.well-known/openid-configuration`) {
    return json({
      issuer: ISSUER,
      authorization_endpoint: `${ISSUER}/authorize`,
      token_endpoint: `${ISSUER}/token`,
      jwks_uri: `${ISSUER}/jwks`,
    });
  }
  if (url === `${ISSUER}/jwks`) return json({ keys: [jwk] });
  if (url === `${ISSUER}/token`) {
    lastTokenRequest = new URLSearchParams(String(init?.body ?? ""));
    const idToken = await new SignJWT(idTokenClaims)
      .setProtectedHeader({ alg: "RS256", kid: "made-up-key" })
      .setIssuer(ISSUER)
      .setAudience(CLIENT_ID)
      .setIssuedAt()
      .setExpirationTime("5m")
      .sign(privateKey);
    return json({ id_token: idToken, access_token: "made-up-access", token_type: "Bearer" });
  }
  return new Response("not found", { status: 404 });
}) as typeof fetch;

type Jar = Map<string, string>;
async function startLogin(): Promise<{ status: number; authUrl: URL | null; jar: Jar }> {
  const res = await loginRoute.GET(new Request("http://localhost:20391/api/auth/oidc/login"));
  const location = res.headers.get("location");
  const jar: Jar = new Map();
  for (const c of res.cookies.getAll()) jar.set(c.name, c.value);
  return { status: res.status, authUrl: location ? new URL(location) : null, jar };
}

async function finish(jar: Jar, params: Record<string, string | null>) {
  const store = {
    get: (name: string) => (jar.has(name) ? { name, value: jar.get(name) as string } : undefined),
    set: (name: string, value: string, opts?: { maxAge?: number }) => {
      if (opts?.maxAge === 0 || value === "") jar.delete(name);
      else jar.set(name, value);
    },
  };
  callbackRoute.oidcCallbackInternals.getCookieStore = (async () => store) as never;
  const url = new URL("http://localhost:20391/api/auth/oidc/callback");
  for (const [k, v] of Object.entries(params)) if (v !== null) url.searchParams.set(k, v);
  const res = await callbackRoute.GET(new Request(url));
  return { location: res.headers.get("location") || "", signedIn: jar.has("auth_token") };
}

const challengeOf = (verifier: string) => createHash("sha256").update(verifier).digest("base64url");

// 1. The start of the sign-in.
const a = await startLogin();
const q = a.authUrl?.searchParams;
check(
  "the start redirects to the provider's authorization endpoint",
  a.status >= 300 &&
    a.status < 400 &&
    a.authUrl?.origin + "" + a.authUrl?.pathname === `${ISSUER}/authorize`,
  `status ${a.status} ${a.authUrl}`
);
check(
  "the authorization address carries the state kept in the cookie",
  !!q?.get("state") && q?.get("state") === a.jar.get("oidc_state"),
  `state ${q?.get("state")} cookie ${a.jar.get("oidc_state")}`
);
check("the authorization address carries a nonce", (q?.get("nonce") || "").length >= 32);
check(
  "the authorization address carries a S256 code challenge",
  q?.get("code_challenge_method") === "S256" &&
    /^[A-Za-z0-9_-]{43}$/.test(q?.get("code_challenge") || "")
);
check(
  "the start keeps nothing secret in the address beyond the public client id",
  !a.authUrl?.toString().includes("secret")
);

// 2. A whole sign-in.
idTokenClaims = { sub: "made-up-sub", email: OWNER, email_verified: true, nonce: q?.get("nonce") };
const ok = await finish(a.jar, { code: "made-up-code", state: q?.get("state") ?? null });
check(
  "a whole sign-in ends on the dashboard with a session",
  ok.location.endsWith("/dashboard") && ok.signedIn,
  ok.location
);
const verifier = lastTokenRequest?.get("code_verifier") || "";
check(
  "the code exchange sends the PKCE verifier of the challenge",
  verifier.length >= 43 && challengeOf(verifier) === q?.get("code_challenge")
);
check(
  "the sign-in cookies are gone after the callback",
  !a.jar.has("oidc_state") && [...a.jar.keys()].every((k) => !k.startsWith("oidc_"))
);

// 3. The same answer a second time (the state cookie is gone).
const again = await finish(a.jar, { code: "made-up-code", state: q?.get("state") ?? null });
check(
  "a used state is refused",
  again.location.includes("oidc_error=invalid_state"),
  again.location
);

// 4. A wrong state.
const b = await startLogin();
idTokenClaims = {
  sub: "made-up-sub",
  email: OWNER,
  email_verified: true,
  nonce: b.authUrl?.searchParams.get("nonce"),
};
const wrongState = await finish(b.jar, { code: "made-up-code", state: "not-the-state" });
check(
  "a wrong state is refused",
  wrongState.location.includes("oidc_error=invalid_state") && !wrongState.signedIn,
  wrongState.location
);

// 5. An ID token with another nonce, and one with none.
const c = await startLogin();
idTokenClaims = { sub: "made-up-sub", email: OWNER, email_verified: true, nonce: "another-nonce" };
const wrongNonce = await finish(c.jar, {
  code: "made-up-code",
  state: c.authUrl?.searchParams.get("state") ?? null,
});
check(
  "an ID token with another nonce is refused",
  wrongNonce.location.includes("oidc_error=id_token_invalid") && !wrongNonce.signedIn,
  wrongNonce.location
);
const d = await startLogin();
idTokenClaims = { sub: "made-up-sub", email: OWNER, email_verified: true };
const noNonce = await finish(d.jar, {
  code: "made-up-code",
  state: d.authUrl?.searchParams.get("state") ?? null,
});
check(
  "an ID token without a nonce is refused",
  noNonce.location.includes("oidc_error=id_token_invalid") && !noNonce.signedIn,
  noNonce.location
);

// 6. A subject that is not on the list.
const e = await startLogin();
idTokenClaims = {
  sub: "someone-else",
  email: "someone@example.test",
  email_verified: true,
  nonce: e.authUrl?.searchParams.get("nonce"),
};
const stranger = await finish(e.jar, {
  code: "made-up-code",
  state: e.authUrl?.searchParams.get("state") ?? null,
});
check(
  "a subject that is not on the list is refused",
  stranger.location.includes("oidc_error=subject_not_allowed") && !stranger.signedIn,
  stranger.location
);

// 7. An empty list lets nobody in: switching OIDC on asks for one entry, and a later settings
// write can still empty the list.
await updateSettings({ oidcAllowedSubjects: [] });
const f = await startLogin();
idTokenClaims = {
  sub: "made-up-sub",
  email: OWNER,
  email_verified: true,
  nonce: f.authUrl?.searchParams.get("nonce"),
};
const emptyList = await finish(f.jar, {
  code: "made-up-code",
  state: f.authUrl?.searchParams.get("state") ?? null,
});
check(
  "with an empty list nobody is let in",
  emptyList.location.includes("oidc_error=subject_not_allowed") && !emptyList.signedIn,
  emptyList.location
);

write(failed ? `${failed} failed` : "all passed");
process.exit(failed ? 1 : 0);
