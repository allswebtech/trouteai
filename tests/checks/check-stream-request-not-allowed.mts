// A Claude OAuth 403 whose body says "Request not allowed" is a per-request refusal, so chatCore
// must not refresh the token and resend. This covers the classifier that drives that decision:
// it matches the Anthropic phrase (any casing), ignores benign 403 bodies, and runs in linear
// time on an untrusted body. Run from the repository root:
//   DATA_DIR=$(mktemp -d) npx tsx --tsconfig tsconfig.json tests/checks/check-stream-request-not-allowed.mts
import { isAnthropicRequestNotAllowed } from "../../open-sse/services/errorClassifier.ts";

let failed = 0;
const check = (name: string, ok: boolean, detail = "") => {
  if (!ok) failed++;
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`);
};

const matches: Array<[string, string]> = [
  ["anthropic error json", '{"type":"error","error":{"type":"forbidden","message":"Request not allowed"}}'],
  ["upper case", "REQUEST NOT ALLOWED"],
  ["embedded in prose", "403 Forbidden: request not allowed for this account"],
];
for (const [name, body] of matches) {
  check(`matches: ${name}`, isAnthropicRequestNotAllowed(body) === true, body.slice(0, 60));
}

const nonMatches: Array<[string, unknown]> = [
  ["invalid token", "Bearer token included in the request is invalid"],
  ["account disabled", "This organization has been disabled."],
  ["plural requests", "requests not allowed here"],
  ["empty string", ""],
  ["null", null],
  ["undefined", undefined],
];
for (const [name, body] of nonMatches) {
  check(`ignores: ${name}`, isAnthropicRequestNotAllowed(body as string) === false, String(body).slice(0, 40));
}

// Linear time on a long untrusted body (the one request thread serves everyone).
{
  const huge = "a ".repeat(500_000) + "request not allowed";
  const start = performance.now();
  const ok = isAnthropicRequestNotAllowed(huge);
  const ms = performance.now() - start;
  check("linear time on a large body", ok === true && ms < 500, `${ms.toFixed(1)}ms`);
}

if (failed > 0) {
  console.log(`FAIL  ${failed} request-not-allowed check(s) failed`);
  process.exit(1);
}
console.log("PASS  check-stream-request-not-allowed");
