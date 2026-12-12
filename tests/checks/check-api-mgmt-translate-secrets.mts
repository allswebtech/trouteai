// Step 4 of the translator (POST /api/translator/translate) shows the final request the gateway
// would send, but never the stored credential: the Authorization and x-api-key headers come
// back as "[REDACTED]", for an API key and for an OAuth access token alike. The URL, the body
// and the plain headers stay. A provider without a connection still answers 400.
// In-process on a throwaway data folder; no server, no network. Made-up values only.
//   DATA_DIR=$(mktemp -d) npx tsx --tsconfig tsconfig.json tests/checks/check-api-mgmt-translate-secrets.mts
const write = (line: string) => process.stdout.write(line + "\n");
for (const k of ["log", "info", "warn", "debug"] as const) console[k] = () => {};
globalThis.fetch = (async () => new Response("{}", { status: 404 })) as never;
process.env.API_KEY_SECRET ||= "fake-check-secret-0000000000000000";

let failed = 0;
const check = (name: string, ok: boolean, detail = "") => {
  if (!ok) failed++;
  write(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`);
};

const OPENAI_KEY = "fake-openai-" + "key-0000";
const ANTHROPIC_KEY = "fake-anthropic-" + "key-0000";
const CLAUDE_TOKEN = "fake-claude-" + "access-0000";

const { createProviderConnection } = await import("../../src/lib/db/providers.ts");
await createProviderConnection({
  provider: "openai",
  authType: "apikey",
  name: "plain",
  apiKey: OPENAI_KEY,
  isActive: true,
});
await createProviderConnection({
  provider: "anthropic",
  authType: "apikey",
  name: "plain",
  apiKey: ANTHROPIC_KEY,
  isActive: true,
});
await createProviderConnection({
  provider: "claude",
  authType: "oauth",
  name: "signed-in",
  accessToken: CLAUDE_TOKEN,
  refreshToken: "fake-claude-" + "refresh-0000",
  isActive: true,
});

const { POST } = await import("../../src/app/api/translator/translate/route.ts");
const step4 = async (provider: string) => {
  const res = await POST(
    new Request("http://localhost/api/translator/translate", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        step: 4,
        provider,
        body: { model: "m-1", messages: [{ role: "user", content: "hi" }] },
      }),
    })
  );
  const text = await res.text();
  let json: any = null;
  try {
    json = JSON.parse(text);
  } catch {}
  return { status: res.status, text, json };
};

for (const [provider, secret] of [
  ["openai", OPENAI_KEY],
  ["anthropic", ANTHROPIC_KEY],
  ["claude", CLAUDE_TOKEN],
] as const) {
  const r = await step4(provider);
  const headers = (r.json?.result?.headers ?? {}) as Record<string, unknown>;
  const credHeaders = Object.entries(headers).filter(([k]) =>
    ["authorization", "x-api-key"].includes(k.toLowerCase())
  );
  check(`${provider}: step 4 answers 200 with url and body`, r.status === 200 &&
    typeof r.json?.result?.url === "string" && r.json?.result?.body?.model === "m-1",
    `status ${r.status}`);
  check(`${provider}: the stored credential is not in the answer`, !r.text.includes(secret));
  check(
    `${provider}: the credential header is there, masked`,
    credHeaders.length > 0 && credHeaders.every(([, v]) => String(v).includes("[REDACTED]")),
    JSON.stringify(credHeaders)
  );
}

const none = await step4("groq");
check("no connection: 400, nothing leaked", none.status === 400 && none.json?.success === false);

write(failed === 0 ? "PASS  translator step 4 hides stored credentials" : `FAIL  ${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
