// Stored and compared ids made with open-sse/utils/digests.ts. Where contentDigest replaced
// createHash("sha256"), a value written by an earlier version must still be found: each one is
// pinned to a literal digest of the earlier code. Where keyedId replaced a bare digest of a
// secret, the value on disk changes once: an old marker is rebuilt, the new one then matches,
// and the id is stable while API_KEY_SECRET stays the same.
import { mkdtempSync, readFileSync, readdirSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

process.env.API_KEY_SECRET = "check-digest-sites-test-secret";
const home = mkdtempSync(join(tmpdir(), "check-digest-sites-"));
process.env.CODEX_CHATGPT_WEB_HOME = home;

const { deriveStableUUIDv4, getCodexInstallationId } =
  await import("../../open-sse/config/codexIdentity.ts");
const { buildToolCallCacheKey } = await import("../../open-sse/services/reasoningCache.ts");
const { scopeHandoffSessionId } =
  await import("../../open-sse/services/combo/handoffSessionScope.ts");
const { connectionRuntimePaths, ensureConnectionStorageState } =
  await import("../../open-sse/executors/chatgpt-web-codex/storageState.ts");
const { fingerprintAdobeCredential } =
  await import("../../open-sse/services/adobeFireflySession.ts");
const { connectionFingerprint } = await import("../../open-sse/services/syntxAuth.ts");
const { stableUuidFrom } = await import("../../open-sse/executors/codebuddy-intl.ts");

let failed = false;
function check(name: string, ok: boolean, detail = "") {
  if (ok) console.log(`PASS ${name}`);
  else {
    failed = true;
    console.log(`FAIL ${name}${detail ? `: ${detail}` : ""}`);
  }
}

// Codex installation ids (stored by 1.1.13 in the upstream's view of an account): same UUIDs.
const seeded = getCodexInstallationId({
  codexFingerprintSeed: "11111111-2222-4333-8444-555555555555",
});
check(
  "seeded installation id is the earlier one",
  seeded === "1846606b-edea-4309-a67a-6f158d03b976",
  seeded
);
const legacy = getCodexInstallationId({ workspaceId: "ws-test-1" });
check(
  "legacy installation id layout is the earlier one",
  legacy === "4a0a5b14-719b-4f62-a2fa-d58e63f36526",
  legacy
);
check(
  "deriveStableUUIDv4 is the earlier one",
  deriveStableUUIDv4("trouteai:codex-installation:v2:11111111-2222-4333-8444-555555555555") ===
    "1846606b-edea-4309-a67a-6f158d03b976"
);

// Reasoning cache rows (SQLite, written by 1.1.13 too) and handoff rows: the same keys.
check(
  "tool-call cache key is the earlier one",
  buildToolCallCacheKey("key-1|sess-1", "call_1") ===
    "tool-call:f849eb29856be37fffe5338ec2512ea680d71f86a39a7cfadba9108fdc8a61b5"
);
check(
  "handoff session scope is the earlier one",
  scopeHandoffSessionId("sess-1", "key-id-1") === "k:c13063f79c8e5b7c:sess-1"
);

// ChatGPT Web profile folders keep their names; the cookie marker is install-keyed now.
const paths = connectionRuntimePaths("conn-test-1");
check(
  "chatgpt-web connection folder name is the earlier one",
  paths.root.endsWith(join("connections", "8b2f4d285ce20ba1650df02b65b2ba0f")),
  paths.root
);
const cookie = "__Secure-next-auth.session-token=test-session-value";
const markerPath = `${paths.storageStatePath}.verified.json`;
mkdirSync(paths.root, { recursive: true });
writeFileSync(paths.storageStatePath, `${JSON.stringify({ cookies: [], origins: [] })}\n`);
// A marker as an earlier build wrote it: the bare SHA-256 of the cookie.
const oldCookieDigest = "2bb5ed26de977802ce197969030a0955831ae7a55f8d988ab2d00059648335b7";
writeFileSync(
  markerPath,
  `${JSON.stringify({ version: 1, authenticated: true, cookieFingerprint: oldCookieDigest })}\n`
);
ensureConnectionStorageState("conn-test-1", cookie);
const rebuilt = JSON.parse(readFileSync(markerPath, "utf8")) as Record<string, unknown>;
const newFingerprint = String(rebuilt.cookieFingerprint || "");
check(
  "an earlier marker is rebuilt once",
  /^[0-9a-f]{64}$/.test(newFingerprint) && newFingerprint !== oldCookieDigest
);
check(
  "the rebuilt state holds the cookie again",
  JSON.stringify(JSON.parse(readFileSync(paths.storageStatePath, "utf8"))).includes(
    "test-session-value"
  )
);
const markerBefore = readFileSync(markerPath, "utf8");
ensureConnectionStorageState("conn-test-1", cookie);
check(
  "the new marker matches on the next call (no rewrite)",
  readFileSync(markerPath, "utf8") === markerBefore
);
check(
  "the marker holds no digest a guessed cookie can be tested against",
  !markerBefore.includes(oldCookieDigest)
);
check("one connection folder", readdirSync(join(home, "connections")).length === 1);

// Adobe Firefly session files: install-keyed, stable while the secret stays, 32 hex characters.
const adobeA = fingerprintAdobeCredential("conn:conn-test-1");
check("adobe credential id is 32 hex characters", /^[0-9a-f]{32}$/.test(adobeA), adobeA);
check(
  "adobe credential id is stable",
  fingerprintAdobeCredential("  conn:conn-test-1 ") === adobeA
);
check("adobe credential id is not the bare digest", adobeA !== "9a37f7a2d28e0fb73fc9423a671bba65");
process.env.API_KEY_SECRET = "check-digest-sites-other-secret";
check(
  "another install gets other adobe ids",
  fingerprintAdobeCredential("conn:conn-test-1") !== adobeA
);
process.env.API_KEY_SECRET = "check-digest-sites-test-secret";
check(
  "the same install gets the same adobe id back",
  fingerprintAdobeCredential("conn:conn-test-1") === adobeA
);

// SYNTX: a connection id is kept; without one, no part of the token is in the fingerprint.
check("syntx keeps the connection id", connectionFingerprint("tok", " conn-9 ") === "conn-9");
// A made-up JWT-shaped bearer token, built from readable parts.
const jwtPart = (o: object) => Buffer.from(JSON.stringify(o)).toString("base64url");
const token = `${jwtPart({ alg: "HS256" })}.${jwtPart({ sub: "test-user" })}.c2lnbmF0dXJlLXRlc3QtdmFsdWU`;
const syntx = connectionFingerprint(`Bearer ${token}`);
check(
  "syntx token fingerprint has no token text",
  /^tok:[0-9a-f]{32}$/.test(syntx) &&
    !syntx.includes(token.slice(0, 12)) &&
    !syntx.includes(token.slice(-8)),
  syntx
);
check("syntx token fingerprint is stable", connectionFingerprint(token) === syntx);
check("syntx empty token", connectionFingerprint("") === "syntx");

// CodeBuddy conversation ids keep the uuid5 shape and stay stable per session key.
const cb = stableUuidFrom("conn-1:session-1");
check(
  "codebuddy id has the v5 shape",
  /^[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(cb),
  cb
);
check(
  "codebuddy id is stable",
  stableUuidFrom("conn-1:session-1") === cb && stableUuidFrom("conn-1:session-2") !== cb
);

process.exit(failed ? 1 : 0);
