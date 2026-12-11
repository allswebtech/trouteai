// The accounts of kiro-refresh-e2e.mjs, in its temporary data folder (DATA_DIR and
// STORAGE_ENCRYPTION_KEY come from that script). FAKE tokens only.
//   tsx kiro-refresh-seed.mts seed   adds the accounts and four combos, prints {"ids":{...}}
//   tsx kiro-refresh-seed.mts read   prints each account as stored: every secret column as it is
//                                    on disk ("enc" when encrypted, else the value) and as read back
import { createProviderConnection, getProviderConnectionById } from "../../src/lib/db/providers.ts";
import { createCombo } from "../../src/lib/db/combos.ts";
import { getDbInstance } from "../../src/lib/db/core.ts";

const MINUTE = 60 * 1000;
const social = { authMethod: "social", region: "us-east-1" };
const idc = {
  authMethod: "idc",
  region: "us-east-1",
  clientId: "trouteai-fake-client",
  clientSecret: "trouteai-fake-client-secret",
};
// In the order of their priority: a plain kiro/<model> request takes the first that works.
// The two "refused" accounts have an access token Kiro answers with 401 and a refresh token it
// refuses; "good" needs no refresh; "social" and "idc" run out in one minute; the two "stale"
// accounts have an access token Kiro answers with 401 although it runs out in 50 minutes, and a
// refresh token that works.
const ACCOUNTS = [
  { name: "refused-social", data: social, expiresInMs: MINUTE, dead: true },
  { name: "refused-idc", data: idc, expiresInMs: MINUTE, dead: true },
  { name: "good", data: social, expiresInMs: 50 * MINUTE, dead: false },
  { name: "social", data: social, expiresInMs: MINUTE, dead: false },
  { name: "idc", data: idc, expiresInMs: MINUTE, dead: false },
  { name: "stale-social", data: social, expiresInMs: 50 * MINUTE, dead: true },
  { name: "stale-idc", data: idc, expiresInMs: 50 * MINUTE, dead: true },
] as const;

const mode = process.argv[2];
if (mode === "seed") {
  const ids: Record<string, string> = {};
  for (const [i, a] of ACCOUNTS.entries()) {
    const expired = a.dead ? "-expired" : "";
    const c = (await createProviderConnection({
      provider: "kiro",
      authType: "oauth",
      name: `rf-${a.name}`,
      priority: i + 1,
      accessToken: `trouteai-fake-kiro-access-${a.name}${expired}`,
      refreshToken: `trouteai-fake-refresh-${a.name}`,
      expiresAt: new Date(Date.now() + a.expiresInMs).toISOString(),
      providerSpecificData: { ...a.data },
      testStatus: "active",
      isActive: true,
    })) as { id: string };
    ids[a.name] = c.id;
  }
  // One combo per refreshing account, its only step pinned to that account.
  for (const name of ["social", "idc", "stale-social", "stale-idc"]) {
    await createCombo({
      name: `rf-${name}`,
      strategy: "priority",
      models: [
        {
          id: `rf-${name}-0`,
          kind: "model",
          model: "kiro/claude-sonnet-5",
          providerId: "kiro",
          connectionId: ids[name],
          weight: 0,
        },
      ],
    });
  }
  console.log(JSON.stringify({ ids }));
} else if (mode === "read") {
  const db = getDbInstance();
  const disk = (v: unknown) =>
    typeof v === "string" && v.startsWith("enc:v1:") ? "enc" : (v ?? null);
  const out: Record<string, unknown> = {};
  for (const a of ACCOUNTS) {
    const row = db
      .prepare("SELECT * FROM provider_connections WHERE name = ?")
      .get(`rf-${a.name}`) as Record<string, unknown> | undefined;
    if (!row) continue;
    const psdRaw = JSON.parse(String(row.provider_specific_data || "{}"));
    const c = (await getProviderConnectionById(String(row.id))) as Record<string, unknown>;
    const psd = (c.providerSpecificData || {}) as Record<string, unknown>;
    const status: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(c)) {
      if (/token|apiKey|providerSpecificData/i.test(k) || v === null || v === undefined) continue;
      status[k] = v;
    }
    out[a.name] = {
      disk: {
        accessToken: disk(row.access_token),
        refreshToken: disk(row.refresh_token),
        clientSecret: disk(psdRaw.clientSecret),
      },
      accessToken: c.accessToken ?? null,
      refreshToken: c.refreshToken ?? null,
      clientId: psd.clientId ?? null,
      clientSecret: psd.clientSecret ?? null,
      status,
    };
  }
  console.log(JSON.stringify(out));
} else {
  console.error("usage: kiro-refresh-seed.mts seed|read");
  process.exit(2);
}
