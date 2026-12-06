// The health page shows the signature cache counters from GET /api/rate-limits
// (getCacheStats). Their answer stays the same: six default signatures and empty layers.
import * as signatureCache from "../../open-sse/services/signatureCache.ts";

let failed = false;
function check(name: string, ok: boolean, detail = "") {
  if (ok) console.log(`PASS ${name}`);
  else {
    failed = true;
    console.log(`FAIL ${name}${detail ? `: ${detail}` : ""}`);
  }
}

const stats = signatureCache.getCacheStats();
const expected = {
  tool: { entries: 0, patterns: 0 },
  family: { entries: 0, patterns: 0 },
  session: { entries: 0, patterns: 0 },
  defaultCount: 6,
};
check("getCacheStats answers as before", JSON.stringify(stats) === JSON.stringify(expected), JSON.stringify(stats));
check("getCacheStats is a function", typeof signatureCache.getCacheStats === "function");

process.exit(failed ? 1 : 0);
