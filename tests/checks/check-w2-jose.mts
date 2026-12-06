// The three places that use jose, with the jose version that is installed: the dashboard session
// token (HS256, made and checked here), the Vertex service-account assertion (RS256 from a PKCS#8
// key, sent to Google's token address) and the OIDC sign-in (an id token checked against the
// provider's key set). The tokens on the other side are built by hand with node:crypto, so a jose
// update is checked against the standard, not against itself. fetch is replaced: no network. Every
// key is made at run time; every name is made up.
// Run from the repository root:
//   DATA_DIR=$(mktemp -d) npx tsx --tsconfig tsconfig.json tests/checks/check-w2-jose.mts
import {
  createHmac,
  createSign,
  createVerify,
  generateKeyPairSync,
  randomUUID,
  type KeyObject,
} from "node:crypto";
import { createRequire } from "node:module";
import { createServer } from "node:net";

const write = (line: string) => process.stdout.write(line + "\n");
for (const k of ["log", "info", "warn", "debug", "error"] as const) console[k] = () => {};
let failed = 0;
const check = (name: string, ok: boolean, detail = "") => {
  if (!ok) failed++;
  write(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`);
};

const secret = "made-up-" + randomUUID();
process.env.JWT_SECRET = secret;
delete process.env.INITIAL_PASSWORD;
// A first finished setup makes the app probe its own port (Codex catalog check). That port is a
// free one taken from the system, never the default 20017, so the probe meets no real gateway.
const ownPort = await new Promise<number>((resolve, reject) => {
  const server = createServer();
  server.once("error", reject);
  server.listen(0, "127.0.0.1", () => {
    const { port } = server.address() as { port: number };
    server.close(() => resolve(port));
  });
});
delete process.env.TROUTEAI_PORT;
delete process.env.DASHBOARD_PORT;
delete process.env.API_PORT;
process.env.PORT = String(ownPort);
const OWN_LOOPBACK = `http://127.0.0.1:${ownPort}/`;

const joseVersion = (createRequire(import.meta.url)("jose/package.json") as { version: string })
  .version;
const session = await import("../../src/server/auth/dashboardSession.ts");
const { getAccessToken, VERTEX_OAUTH_SCOPES } = await import("../../open-sse/executors/vertex.ts");
const { GET: oidcCallback, oidcCallbackInternals } =
  await import("../../src/app/api/auth/oidc/callback/route.ts");
const { updateSettings } = await import("../../src/lib/db/settings.ts");

const b64u = (v: unknown) =>
  Buffer.from(typeof v === "string" ? v : JSON.stringify(v)).toString("base64url");
const part = (token: string, i: number) => {
  try {
    return JSON.parse(Buffer.from(token.split(".")[i] || "", "base64url").toString("utf8"));
  } catch {
    return {};
  }
};
function hs256(payload: object, key: string, header: object = { alg: "HS256", typ: "JWT" }) {
  const head = `${b64u(header)}.${b64u(payload)}`;
  return `${head}.${createHmac("sha256", key).update(head).digest("base64url")}`;
}
function rs256(payload: object, key: KeyObject, kid: string) {
  const head = `${b64u({ alg: "RS256", typ: "JWT", kid })}.${b64u(payload)}`;
  return `${head}.${createSign("RSA-SHA256").update(head).sign(key).toString("base64url")}`;
}
const now = () => Math.floor(Date.now() / 1000);

// ---- the fake services ------------------------------------------------------------------------
const GOOGLE_TOKEN = "https://oauth2.googleapis.com/token";
const ISSUER = "https://sign-in.example";
const TOKEN_URL = `${ISSUER}/oauth/token`;
const JWKS_URL = `${ISSUER}/keys`;
const ACCESS = "made-up-access-" + randomUUID();
type Call = { url: string; method: string; headers: Headers; body: string };
const calls: Call[] = [];
let idTokenToGive = "";
let keySet: unknown = { keys: [] };
globalThis.fetch = (async (input: unknown, init: RequestInit = {}) => {
  const url = input instanceof Request ? input.url : String(input);
  calls.push({
    url,
    method: init.method || "GET",
    headers: new Headers(init.headers),
    body: String(init.body ?? ""),
  });
  const json = (v: unknown) =>
    new Response(JSON.stringify(v), { headers: { "content-type": "application/json" } });
  if (url === GOOGLE_TOKEN) return json({ access_token: ACCESS, expires_in: 3600 });
  if (url === `${ISSUER}/.well-known/openid-configuration`) {
    return json({ issuer: ISSUER, token_endpoint: TOKEN_URL, jwks_uri: JWKS_URL });
  }
  if (url === TOKEN_URL) return json({ id_token: idTokenToGive, token_type: "Bearer" });
  if (url === JWKS_URL) return json(keySet);
  return new Response("not found", { status: 404 });
}) as typeof fetch;

// ---- the dashboard session token (HS256) ------------------------------------------------------
const token = await session.signDashboardSession();
const header = part(token, 0);
check(
  "a session token is a three-part JWT with the HS256 header",
  token.split(".").length === 3 && header.alg === "HS256" && Object.keys(header).length === 1,
  JSON.stringify(header)
);
const signedHere = token.split(".").slice(0, 2).join(".");
check(
  "its signature is the HMAC-SHA256 of its first two parts with JWT_SECRET",
  token.split(".")[2] === createHmac("sha256", secret).update(signedHere).digest("base64url")
);
const payload = await session.verifyDashboardSession(token).catch(() => null);
check(
  "the session token is accepted, with authenticated, sv 0, a jti and 30 days from iat to exp",
  !!payload &&
    payload.authenticated === true &&
    payload.sv === 0 &&
    typeof payload.jti === "string" &&
    typeof payload.iat === "number" &&
    payload.exp === payload.iat + session.SESSION_MAX_AGE_SECONDS,
  JSON.stringify(payload)
);
const claims = { authenticated: true, sv: 0, jti: randomUUID(), iat: now(), exp: now() + 600 };
check(
  "a token built by hand with the same secret is accepted",
  await session.isDashboardSessionTokenValid(hs256(claims, secret))
);
const parts = token.split(".");
const swapped = `${parts[0]}.${parts[1]}.${parts[2][0] === "A" ? "B" : "A"}${parts[2].slice(1)}`;
check(
  "a session token with a changed signature is refused",
  !(await session.isDashboardSessionTokenValid(swapped))
);
check(
  "a token signed with another secret is refused",
  !(await session.isDashboardSessionTokenValid(hs256(claims, "made-up-other-secret")))
);
check(
  "an unsigned token (alg none) is refused",
  !(await session.isDashboardSessionTokenValid(
    `${b64u({ alg: "none", typ: "JWT" })}.${b64u(claims)}.`
  ))
);
check(
  "an expired token is refused",
  !(await session.isDashboardSessionTokenValid(
    hs256({ ...claims, iat: now() - 600, exp: now() - 60 }, secret)
  ))
);
await session.revokeDashboardSession(token);
check(
  "a signed-out session token is refused, a second token is still accepted",
  !(await session.isDashboardSessionTokenValid(token)) &&
    (await session.isDashboardSessionTokenValid(await session.signDashboardSession()))
);

// ---- the Vertex service-account assertion (RS256 from PKCS#8) ---------------------------------
const sa = generateKeyPairSync("rsa", { modulusLength: 2048 });
const account = {
  type: "service_account",
  project_id: "shop-project",
  private_key_id: "made-up-key-id-1",
  private_key: sa.privateKey.export({ type: "pkcs8", format: "pem" }).toString(),
  client_email: "alpha-sa.shop-project",
};
let start = calls.length;
const access = await getAccessToken(account).catch((e: Error) => `error: ${e.message}`);
const tokenCalls = calls.slice(start).filter((c) => c.url === GOOGLE_TOKEN);
check(
  "the Vertex service account gets its access token in one POST to the token address",
  access === ACCESS && tokenCalls.length === 1 && tokenCalls[0].method === "POST",
  `${tokenCalls.length} calls`
);
const form = new URLSearchParams(tokenCalls[0]?.body ?? "");
const assertion = form.get("assertion") ?? "";
check(
  "the form carries the jwt-bearer grant and the assertion",
  form.get("grant_type") === "urn:ietf:params:oauth:grant-type:jwt-bearer" &&
    assertion.split(".").length === 3
);
const aHeader = part(assertion, 0);
check(
  "the assertion header is RS256 with the key id of the service account",
  aHeader.alg === "RS256" && aHeader.kid === account.private_key_id,
  JSON.stringify(aHeader)
);
const [ah, ap, as] = assertion.split(".");
check(
  "the assertion signature checks out with the public key of the service account",
  !!as &&
    createVerify("RSA-SHA256")
      .update(`${ah}.${ap}`)
      .verify(sa.publicKey, Buffer.from(as, "base64url"))
);
const aClaims = part(assertion, 1);
check(
  "the assertion claims: iss and sub the account, aud the token address, one hour, the scopes",
  aClaims.iss === account.client_email &&
    aClaims.sub === account.client_email &&
    aClaims.aud === GOOGLE_TOKEN &&
    aClaims.exp - aClaims.iat === 3600 &&
    aClaims.scope === VERTEX_OAUTH_SCOPES.join(" "),
  JSON.stringify({ ...aClaims, scope: undefined })
);
start = calls.length;
check(
  "a second token request is answered from the cache, with no call",
  (await getAccessToken(account)) === ACCESS && calls.length === start
);

// ---- the OIDC sign-in (an id token against the provider's key set) ----------------------------
const CLIENT = "shop-dashboard";
const HOST = "localhost:20555";
const OWN = `http://${HOST}`;
const idp = generateKeyPairSync("rsa", { modulusLength: 2048 });
const stranger = generateKeyPairSync("rsa", { modulusLength: 2048 });
const KID = "made-up-kid-1";
keySet = {
  keys: [{ ...idp.publicKey.export({ format: "jwk" }), kid: KID, alg: "RS256", use: "sig" }],
};
await updateSettings({
  setupComplete: true,
  requireLogin: true,
  oidcEnabled: true,
  oidcIssuer: ISSUER,
  oidcClientId: CLIENT,
  oidcClientSecret: "made-up-" + "client-secret",
  oidcAllowedSubjects: ["alpha-user"],
});

const jar = new Map<string, string>();
const store = {
  get: (name: string) => (jar.has(name) ? { name, value: jar.get(name) as string } : undefined),
  set: (name: string, value: string) => void jar.set(name, value),
};
oidcCallbackInternals.getCookieStore = (async () =>
  store) as unknown as typeof oidcCallbackInternals.getCookieStore;

/** One sign-in as the browser comes back from the provider; the id token gets the nonce sent. */
async function signIn(makeIdToken: (nonce: string) => string) {
  jar.clear();
  const state = "state-" + randomUUID();
  const nonce = "nonce-" + randomUUID();
  jar.set("oidc_state", state);
  jar.set("oidc_nonce", nonce);
  jar.set("oidc_verifier", VERIFIER);
  idTokenToGive = makeIdToken(nonce);
  const res = await oidcCallback(
    new Request(`${OWN}/api/auth/oidc/callback?code=made-up-code&state=${state}`, {
      headers: { host: HOST },
    })
  );
  return { location: res.headers.get("location") || "", cookie: jar.get("auth_token") || "" };
}
const VERIFIER = "made-up-verifier-" + randomUUID();
const idClaims = (nonce: string) => ({
  iss: ISSUER,
  aud: CLIENT,
  sub: "alpha-user",
  nonce,
  iat: now(),
  exp: now() + 300,
});
const signedBy =
  (key: KeyObject, kid: string, extra: object = {}) =>
  (nonce: string) =>
    rs256({ ...idClaims(nonce), ...extra }, key, kid);

start = calls.length;
let r = await signIn(signedBy(idp.privateKey, KID));
check(
  "a valid id token signs in: redirect to the dashboard and a session cookie",
  r.location === `${OWN}/dashboard` && (await session.isDashboardSessionTokenValid(r.cookie)),
  r.location
);
const sent = calls.slice(start);
const exchange = sent.find((c) => c.url === TOKEN_URL);
const exForm = new URLSearchParams(exchange?.body ?? "");
check(
  "the code goes to the discovered token address with the client id, the callback and the verifier",
  exchange?.method === "POST" &&
    exForm.get("grant_type") === "authorization_code" &&
    exForm.get("code") === "made-up-code" &&
    exForm.get("client_id") === CLIENT &&
    exForm.get("redirect_uri") === `${OWN}/api/auth/oidc/callback` &&
    exForm.get("code_verifier") === VERIFIER
);
const keyCall = sent.find((c) => c.url === JWKS_URL);
const ua = keyCall?.headers.get("user-agent") ?? "";
check(
  "the key set is fetched from the discovered address, named by jose and its installed version",
  !!keyCall &&
    ua === `jose/v${joseVersion}` &&
    (keyCall.headers.get("accept") ?? "").includes("application/jwk-set+json"),
  ua
);

const refused = async (name: string, makeIdToken: (nonce: string) => string) => {
  const res = await signIn(makeIdToken);
  check(
    name,
    res.location === `${OWN}/login?oidc_error=id_token_invalid` && res.cookie === "",
    res.location
  );
};
await refused(
  "an id token for another client is refused",
  signedBy(idp.privateKey, KID, { aud: "other-client" })
);
await refused(
  "an id token from another issuer is refused",
  signedBy(idp.privateKey, KID, { iss: "https://other.example" })
);
await refused(
  "an id token signed by another key with the same kid is refused",
  signedBy(stranger.privateKey, KID)
);
await refused(
  "an expired id token is refused",
  signedBy(idp.privateKey, KID, { iat: now() - 600, exp: now() - 300 })
);
await refused(
  "an unsigned id token (alg none) is refused",
  (nonce) => `${b64u({ alg: "none", typ: "JWT" })}.${b64u(idClaims(nonce))}.`
);
await refused(
  "an id token with a key id the key set does not have is refused",
  signedBy(idp.privateKey, "made-up-kid-2")
);
await refused(
  "an id token with the nonce of another sign-in is refused",
  signedBy(idp.privateKey, KID, { nonce: "nonce-other" })
);

await updateSettings({ oidcAllowedSubjects: ["beta-user"] });
r = await signIn(signedBy(idp.privateKey, KID));
check(
  "a subject outside the allowed list is refused",
  r.location === `${OWN}/login?oidc_error=subject_not_allowed` && r.cookie === "",
  r.location
);
await updateSettings({ oidcAllowedSubjects: ["alpha-user"] });
r = await signIn(signedBy(idp.privateKey, KID));
check(
  "a subject on the allowed list signs in",
  r.location === `${OWN}/dashboard` && (await session.isDashboardSessionTokenValid(r.cookie)),
  r.location
);
const keyFetches = calls.filter((c) => c.url === JWKS_URL).length;
check("the key set is fetched once for all sign-ins", keyFetches === 1, `${keyFetches} fetches`);
const off = calls.filter(
  (c) =>
    c.url !== GOOGLE_TOKEN && !c.url.startsWith(`${ISSUER}/`) && !c.url.startsWith(OWN_LOOPBACK)
);
check(
  "no request left for another address than the fakes and the own free port",
  off.length === 0,
  off.map((c) => c.url).join(" ")
);

process.exit(failed ? 1 : 0);
