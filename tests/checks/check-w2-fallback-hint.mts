// Check that the short connection cooldown for a local service fault is taken when the
// executor's hint header arrives, in the name the executor writes and in any letter case.
// Run from the repository root:
//   DATA_DIR=$(mktemp -d) npx tsx --tsconfig tsconfig.json tests/checks/check-w2-fallback-hint.mts
import fs from "node:fs";
import { serviceSupervisorCooldown } from "../../open-sse/config/errorConfig.ts";

let failed = 0;
function check(name: string, ok: boolean, detail = "") {
  if (!ok) failed++;
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`);
}

// The name the Gemini Web executor puts on its 503 when the browser is missing.
const source = fs.readFileSync("open-sse/executors/gemini-web.ts", "utf8");
const written = source.match(/"(X-[A-Za-z-]*Fallback-Hint)":\s*"connection_cooldown"/)?.[1] ?? "";
check("the executor writes a fallback hint header", written !== "", written);

const hint = "connection_cooldown";
check(
  "a Headers object with the name the executor writes gives the cooldown",
  serviceSupervisorCooldown(503, new Headers({ [written]: hint }))?.cooldownMs === 5_000
);
check(
  "a plain record with the name in lower case gives the cooldown",
  serviceSupervisorCooldown(503, { [written.toLowerCase()]: hint })?.cooldownMs === 5_000
);
check(
  "a plain record with the name as written gives the cooldown",
  serviceSupervisorCooldown(503, { [written]: hint })?.reason === "service_not_running"
);
check(
  "the cooldown skips the provider breaker",
  serviceSupervisorCooldown(503, new Headers({ [written]: hint }))?.skipProviderBreaker === true
);
check(
  "a 503 without the hint is not a service fault",
  serviceSupervisorCooldown(503, new Headers({ "content-type": "application/json" })) === null
);
check(
  "a 500 with the hint is not a service fault",
  serviceSupervisorCooldown(500, new Headers({ [written]: hint })) === null
);
check(
  "another hint value is not a service fault",
  serviceSupervisorCooldown(503, new Headers({ [written]: "something_else" })) === null
);
check("no headers is not a service fault", serviceSupervisorCooldown(503, null) === null);

process.exit(failed ? 1 : 0);
