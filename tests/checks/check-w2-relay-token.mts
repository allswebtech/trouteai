// A relay token is created, found again by the hash of its raw value, and a disabled one is not
// found. In-process, no server:
//   DATA_DIR=$(mktemp -d) npx tsx --tsconfig tsconfig.json tests/checks/check-w2-relay-token.mts
import { createHash } from "node:crypto";
import {
  createRelayToken,
  getRelayTokenByHash,
  toggleRelayToken,
} from "../../src/lib/db/relayProxies.ts";

let failed = 0;
const check = (name: string, ok: boolean, detail = "") => {
  if (!ok) failed++;
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`);
};

let created: ReturnType<typeof createRelayToken> | null = null;
try {
  created = createRelayToken({ name: "shop" });
} catch (error) {
  check("a relay token is created", false, error instanceof Error ? error.message : String(error));
}
if (created) {
  check("a relay token is created", created.rawToken.startsWith("relay_"));
  const hash = createHash("sha256").update(created.rawToken).digest("hex");
  check("it is stored by the hash of its value", created.tokenHash === hash);
  check("and found by that hash", getRelayTokenByHash(hash)?.id === created.id);
  toggleRelayToken(created.id, false);
  check("a disabled token is not found", getRelayTokenByHash(hash) === null);
}

process.exit(failed ? 1 : 0);
