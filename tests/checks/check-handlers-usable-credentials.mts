// isUsableCredentials (src/sse/services/credentialSentinel.ts): a credential selection result is
// credentials a request can be sent with only when it is not null and none of the sentinels
// getProviderCredentials returns in their place. Offline, no database. Run from the repository root:
//   sh tests/checks/run.sh check-handlers-usable-credentials.mts
import { isUsableCredentials } from "../../src/sse/services/credentialSentinel.ts";

let failed = 0;
const check = (name: string, ok: boolean) => {
  if (!ok) failed++;
  process.stdout.write(`${ok ? "PASS" : "FAIL"}  ${name}\n`);
};

const account = { apiKey: "sk-made-up", accessToken: null, connectionId: "c1", provider: "jina-ai" };
const keyless = { apiKey: "", accessToken: null, connectionId: "c2", provider: "keyless" };

check("null is not usable", !isUsableCredentials(null));
check("undefined is not usable", !isUsableCredentials(undefined));
check("a string is not usable", !isUsableCredentials("sk-made-up"));
check("an account's credentials are usable", isUsableCredentials(account));
check("a keyless account (empty key) is usable", isUsableCredentials(keyless));
check(
  "credentials with their claimed lease are usable",
  isUsableCredentials({ ...account, exclusiveLease: { id: "l1" } })
);
check(
  "a keyless account with its claimed lease is usable",
  isUsableCredentials({ ...keyless, exclusiveLease: { id: "l2" } })
);
check(
  "a lease claimed without credentials is not usable",
  !isUsableCredentials({ exclusiveLease: { id: "l3" }, connectionId: "c1", provider: "jina-ai" })
);
for (const [name, sentinel] of [
  ["every account rate limited", { allRateLimited: true, retryAfter: "x" }],
  ["every account expired", { allExpired: true, expiredCount: 2, expiredStatus: "expired" }],
  ["blocked by the key's policy", { blockedByKeyPolicy: true, blockedCount: 1 }],
  ["lease on another connection", { leaseConnectionMismatch: true }],
  ["stale lease fence", { leaseFenceStale: true }],
  ["lease required", { leaseRequired: true }],
  ["waiting for capacity", { waitingForCapacity: true, retryAfter: "x" }],
  ["no account serves the model", { modelUnavailable: true }],
  ["the account's lease is busy", { leaseUnavailable: true, selectedConnectionId: "c1" }],
] as const) {
  check(`${name}: not usable`, !isUsableCredentials(sentinel));
}
check("a false flag is not a sentinel", isUsableCredentials({ ...account, allRateLimited: false }));

process.stdout.write(failed ? `\nFAIL  ${failed} check(s) failed\n` : "\nPASS  all checks\n");
process.exit(failed ? 1 : 0);
