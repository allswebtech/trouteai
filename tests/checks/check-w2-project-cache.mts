// The Antigravity project bootstrap remembers the project of each access token, so a token's
// loadCodeAssist round-trip runs once. The memory was keyed by the token and never emptied:
// each token refresh added an entry for good, holding old access tokens in memory for the life
// of the server. It now keeps the 500 most recent tokens. In-process: the fetch is a stub.
//
//   DATA_DIR=$(mktemp -d) npx tsx --tsconfig tsconfig.json tests/checks/check-w2-project-cache.mts
process.on("warning", () => {});

const boot = await import("../../open-sse/services/antigravityProjectBootstrap.ts");

let failed = 0;
const check = (name: string, ok: boolean, detail = "") => {
  if (!ok) failed++;
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`);
};

let calls = 0;
const fetchStub = async () => {
  calls++;
  return new Response(JSON.stringify({ cloudaicompanionProject: "example-project" }), {
    status: 200,
    headers: { "content-type": "application/json" },
  });
};
const token = (i: number) => "token-" + "x".repeat(8) + "-" + i;

boot.clearAntigravityProjectCache();
for (let i = 0; i < 600; i++) {
  await boot.ensureAntigravityProjectAssigned(token(i), fetchStub);
}
check(
  "the oldest of 600 tokens is no longer held",
  boot.getAntigravityProjectFromCache(token(0)) === undefined,
  String(boot.getAntigravityProjectFromCache(token(0)))
);
check(
  "the newest token is still held",
  boot.getAntigravityProjectFromCache(token(599)) === "example-project"
);

const before = calls;
const again = await boot.ensureAntigravityProjectAssigned(token(599), fetchStub);
check(
  "a held token needs no second round-trip, as before",
  again === "example-project" && calls === before,
  `${calls - before} extra calls`
);

console.log(failed ? `${failed} failed` : "all passed");
process.exit(failed ? 1 : 0);
