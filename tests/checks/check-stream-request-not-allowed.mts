// A Claude OAuth 403 whose body says "Request not allowed" is a per-request refusal, so chatCore
// must not refresh the token and resend. This covers the classifier that drives that decision:
// it matches the Anthropic phrase (any casing), ignores benign 403 bodies, and runs in linear
// time on an untrusted body; and the gate chatCore calls (isClaudeRequestNotAllowed403), which
// reads the body only for a Claude 403 on a refreshable account and leaves the response unread. Run from the repository root:
//   DATA_DIR=$(mktemp -d) npx tsx --tsconfig tsconfig.json tests/checks/check-stream-request-not-allowed.mts
import { isAnthropicRequestNotAllowed } from "../../open-sse/services/errorClassifier.ts";
import { isClaudeRequestNotAllowed403 } from "../../open-sse/handlers/chatCore/claudeRequestGates.ts";

let failed = 0;
const check = (name: string, ok: boolean, detail = "") => {
  if (!ok) failed++;
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`);
};

const matches: Array<[string, string]> = [
  [
    "anthropic error json",
    '{"type":"error","error":{"type":"forbidden","message":"Request not allowed"}}',
  ],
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
  check(
    `ignores: ${name}`,
    isAnthropicRequestNotAllowed(body as string) === false,
    String(body).slice(0, 40)
  );
}

// Linear time on a long untrusted body (the one request thread serves everyone).
{
  const huge = "a ".repeat(500_000) + "request not allowed";
  const start = performance.now();
  const ok = isAnthropicRequestNotAllowed(huge);
  const ms = performance.now() - start;
  check("linear time on a large body", ok === true && ms < 500, `${ms.toFixed(1)}ms`);
}

// The gate chatCore uses before a token refresh.
{
  const refusal = '{"type":"error","error":{"type":"forbidden","message":"Request not allowed"}}';
  const res = (status: number, body = refusal) => new Response(body, { status });
  const oauth = { refreshToken: "rt-fake" };
  const cases: Array<[string, Response, string | null, unknown, boolean]> = [
    ["claude 403 refusal → skip refresh", res(403), "claude", oauth, true],
    ["anthropic 403 refusal → skip refresh", res(403), "anthropic", oauth, true],
    [
      "cc-compatible 403 refusal → skip refresh",
      res(403),
      "anthropic-compatible-cc-x",
      oauth,
      true,
    ],
    ["claude 403 other body → refresh", res(403, "token expired"), "claude", oauth, false],
    ["claude 401 refusal text → refresh", res(401), "claude", oauth, false],
    ["non-claude 403 refusal → refresh", res(403), "openai", oauth, false],
    ["no refresh token → not read", res(403), "claude", { apiKey: "k" }, false],
    ["empty refresh token → not read", res(403), "claude", { refreshToken: "" }, false],
    ["no credentials → not read", res(403), "claude", null, false],
  ];
  for (const [name, response, provider, creds, want] of cases) {
    const got = await isClaudeRequestNotAllowed403(response, provider, creds as any);
    check(`gate: ${name}`, got === want, String(got));
  }
  // The original response body stays readable for the error path.
  const original = res(403);
  await isClaudeRequestNotAllowed403(original, "claude", oauth);
  check(
    "gate: original body left intact",
    !original.bodyUsed && (await original.text()) === refusal
  );
}

if (failed > 0) {
  console.log(`FAIL  ${failed} request-not-allowed check(s) failed`);
  process.exit(1);
}
console.log("PASS  check-stream-request-not-allowed");
