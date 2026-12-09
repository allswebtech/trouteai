// Kiro accounts: adding a second Kiro account never overwrites the first. A Q Developer profile
// names a profile, not an account (Kiro's fixed social profile is shared by every Google/GitHub
// login, an organization profile by every member), and a Builder ID / social import gets its OIDC
// client from this machine's shared AWS SSO cache. Neither alone may pick an existing connection.
// Fake values only, offline: fetch is replaced, and HOME points at a temporary folder with a
// made-up SSO cache, so no real credential file is read.
// Run from the repository root:
//   DATA_DIR=$(mktemp -d) npx tsx --tsconfig tsconfig.json tests/checks/check-kiro-identity-accounts.mts
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { findKiroConnectionByIdentity } from "../../src/lib/oauth/kiroConnectionIdentity.ts";
import { KIRO_SOCIAL_PROFILE_ARN } from "../../open-sse/config/kiroIdentity.ts";
// Loaded before fetch is replaced below: these modules wrap fetch for proxies when they load.
import { POST as importToken } from "../../src/app/api/oauth/kiro/import/route.ts";
import { findKiroConnectionByProfileArn } from "../../src/app/api/oauth/kiro/auto-import/route.ts";
import { updateSettings } from "../../src/lib/db/settings.ts";
import { getProviderConnections } from "../../src/lib/db/providers.ts";

let pass = 0;
let fail = 0;
function check(name: string, ok: boolean, detail = "") {
  if (ok) pass++;
  else fail++;
  console.log(`${ok ? "PASS" : "FAIL"} ${name}${detail ? ` (${detail})` : ""}`);
}
const idOf = (c: { id?: unknown } | null) => (c ? String(c.id) : "none");

const ORG = "arn:aws:codewhisperer:us-east-1:000000000000:profile/ORGPROFILE";

// 1. The matching rule.
const googleA = {
  id: "google-a",
  authType: "oauth",
  email: null,
  providerSpecificData: { authMethod: "imported", profileArn: KIRO_SOCIAL_PROFILE_ARN },
};
check(
  "second Google/GitHub login (shared social profile, no e-mail) makes a new connection",
  findKiroConnectionByIdentity([googleA], {
    authType: "oauth",
    profileArn: KIRO_SOCIAL_PROFILE_ARN,
    email: null,
  }) === null
);
check(
  "profile with only spaces as e-mail and client id: still no match",
  findKiroConnectionByIdentity([googleA], {
    profileArn: KIRO_SOCIAL_PROFILE_ARN,
    email: "   ",
    clientId: " ",
  }) === null
);

const idcA = {
  id: "idc-a",
  authType: "oauth",
  email: "a@example.test",
  providerSpecificData: { authMethod: "idc", profileArn: ORG, clientId: "client-a" },
};
check(
  "same IdC account signing in again (same profile, same client) updates it",
  idOf(
    findKiroConnectionByIdentity([idcA], {
      authType: "oauth",
      profileArn: ORG,
      clientId: "client-a",
    })
  ) === "idc-a"
);
check(
  "same account by e-mail, any case and spaces, updates it",
  idOf(
    findKiroConnectionByIdentity([idcA], { profileArn: ` ${ORG} `, email: " A@Example.TEST " })
  ) === "idc-a"
);
check(
  "another member of the organization (other e-mail) makes a new connection",
  findKiroConnectionByIdentity([idcA], { profileArn: ORG, email: "b@example.test" }) === null
);
check(
  "another member (other client id) makes a new connection",
  findKiroConnectionByIdentity([idcA], { profileArn: ORG, clientId: "client-b" }) === null
);
check(
  "new e-mail on a stored row without e-mail but same client: same account",
  idOf(
    findKiroConnectionByIdentity([{ ...idcA, email: null }], {
      profileArn: ORG,
      clientId: "client-a",
      email: "a@example.test",
    })
  ) === "idc-a"
);

const idcB = {
  id: "idc-b",
  authType: "oauth",
  email: "b@example.test",
  providerSpecificData: { authMethod: "idc", profileArn: ORG, clientId: "client-b" },
};
check(
  "two members on one profile: the e-mail picks the right one",
  idOf(findKiroConnectionByIdentity([idcA, idcB], { profileArn: ORG, email: "b@example.test" })) ===
    "idc-b"
);
check(
  "two members on one profile: the client id picks the right one",
  idOf(findKiroConnectionByIdentity([idcA, idcB], { profileArn: ORG, clientId: "client-a" })) ===
    "idc-a"
);

const keyA = {
  id: "key-a",
  authType: "apikey",
  name: "Kiro API Key (us-east-1, aaaaaaaa)",
  email: null,
  providerSpecificData: { authMethod: "api_key", profileArn: ORG },
};
check(
  "a second API key on the same profile makes a new connection",
  findKiroConnectionByIdentity([keyA], {
    authType: "apikey",
    profileArn: ORG,
    name: "Kiro API Key (us-east-1, bbbbbbbb)",
  }) === null
);
check(
  "the same API key again updates it (by its name)",
  idOf(
    findKiroConnectionByIdentity([keyA], {
      authType: "apikey",
      profileArn: ORG,
      name: "Kiro API Key (us-east-1, aaaaaaaa)",
    })
  ) === "key-a"
);
check(
  "an OAuth login never picks an API-key connection",
  findKiroConnectionByIdentity([keyA], {
    authType: "oauth",
    profileArn: ORG,
    email: "a@example.test",
  }) === null
);
check(
  "odd stored data does not throw",
  findKiroConnectionByIdentity(
    [
      { id: "x", providerSpecificData: null },
      { id: "y", providerSpecificData: ["arn"] as never },
      { id: "z", providerSpecificData: "arn" as never, email: 5 as never },
    ],
    { profileArn: ORG, email: "a@example.test", clientId: "c" }
  ) === null
);

// The auto-import helper follows the same rule: a profile alone never matches, the profile with
// the login's e-mail does (only the pure helper is used here, the route is never called).
const orgMember = {
  id: "org-a",
  email: "a@example.test",
  providerSpecificData: { profileArn: ORG },
};
check(
  "auto-import helper: a profile ARN alone does not match",
  findKiroConnectionByProfileArn([orgMember], ORG) === null
);
check(
  "auto-import helper: the profile ARN with the same e-mail matches",
  idOf(findKiroConnectionByProfileArn([orgMember], ORG, { email: "A@example.test" })) === "org-a"
);
check(
  "auto-import helper: the profile ARN with another e-mail does not match",
  findKiroConnectionByProfileArn([orgMember], ORG, { email: "b@example.test" }) === null
);

// 2. The import route: two Builder ID accounts imported on one machine share the cached SSO
// client of that machine. The second import must add a connection, not replace the first.
const home = mkdtempSync(join(tmpdir(), "kiro-accounts-home-"));
mkdirSync(join(home, ".aws", "sso", "cache"), { recursive: true });
writeFileSync(
  join(home, ".aws", "sso", "cache", "made-up-registration.json"),
  JSON.stringify({
    clientId: "shared-cached-client",
    clientSecret: "made-up-secret",
    region: "us-east-1",
    clientSecretExpiresAt: "2099-01-01T00:00:00Z",
  })
);
const realHome = process.env.HOME;
process.env.HOME = home;

const realFetch = globalThis.fetch;
const oidcClients: string[] = [];
globalThis.fetch = (async (input: unknown, init?: RequestInit) => {
  const url = typeof input === "string" ? input : String((input as { url?: string })?.url || input);
  if (url === "https://oidc.us-east-1.amazonaws.com/token") {
    const sent = JSON.parse(String(init?.body || "{}")) as {
      clientId?: string;
      refreshToken?: string;
    };
    oidcClients.push(String(sent.clientId));
    return new Response(
      JSON.stringify({
        accessToken: `not-a-jwt-${sent.refreshToken}`,
        refreshToken: sent.refreshToken,
        expiresIn: 3600,
      }),
      { status: 200 }
    );
  }
  return new Response("{}", { status: 404 });
}) as typeof fetch;

try {
  await updateSettings({ requireLogin: false });
  const send = (token: string, extra: Record<string, unknown> = {}) =>
    importToken(
      new Request("http://127.0.0.1/api/oauth/kiro/import", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ refreshToken: token, ...extra }),
      })
    );
  const first = await send("aorAAAAAG-made-up-account-one");
  const second = await send("aorAAAAAG-made-up-account-two");
  const rows = (await getProviderConnections({ provider: "kiro" })) as Array<{
    id: string;
    refreshToken?: string;
    providerSpecificData?: { clientId?: string; authMethod?: string };
  }>;
  check(
    "both Builder ID imports used the machine's shared cached client",
    oidcClients.length === 2 && oidcClients.every((c) => c === "shared-cached-client"),
    oidcClients.join(",")
  );
  check(
    "two Builder ID accounts on one machine: two connections",
    first.status === 200 && second.status === 200 && rows.length === 2,
    `${first.status} ${second.status} rows=${rows.length}`
  );
  check(
    "each connection keeps its own refresh token",
    new Set(rows.map((r) => r.refreshToken)).size === 2 &&
      rows.some((r) => r.refreshToken === "aorAAAAAG-made-up-account-one")
  );

  // IAM Identity Center: the client id is the account's own registration, so importing the
  // same account again updates it.
  const idc = {
    clientId: "idc-own-client",
    clientSecret: "made-up-idc-secret",
    region: "us-east-1",
  };
  const idc1 = await send("aorAAAAAG-made-up-idc", idc);
  const afterFirst = ((await getProviderConnections({ provider: "kiro" })) as unknown[]).length;
  const idc2 = await send("aorAAAAAG-made-up-idc-rotated", idc);
  const afterSecond = ((await getProviderConnections({ provider: "kiro" })) as unknown[]).length;
  check(
    "IdC import of the same account again updates it",
    idc1.status === 200 && idc2.status === 200 && afterFirst === 3 && afterSecond === 3,
    `${idc1.status} ${idc2.status} ${afterFirst} ${afterSecond}`
  );
} finally {
  globalThis.fetch = realFetch;
  if (realHome === undefined) delete process.env.HOME;
  else process.env.HOME = realHome;
  rmSync(home, { recursive: true, force: true });
}

console.log(`\n${pass}/${pass + fail} passed`);
process.exit(fail ? 1 : 0);
