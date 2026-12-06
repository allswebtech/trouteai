// PUT /api/settings/background-degradation takes the background-task settings. A body whose fields
// have the wrong type (a number for the pattern list, a list for the model map) is refused with
// 400 and changes nothing: the request path reads the same settings for every chat request
// (open-sse/handlers/chatCore/backgroundRedirect.ts), so a broken value must never be stored.
// What the dashboard's Background tab sends is still saved. In-process, no server, no network.
// Run from the repository root:
//   DATA_DIR=$(mktemp -d) npx tsx --tsconfig tsconfig.json tests/checks/check-w2-background-config.mts
process.env.JWT_SECRET ||= "fake-check-jwt-secret-" + "000000000000000000000000";
const write = (line: string) => process.stdout.write(line + "\n");
for (const k of ["log", "info", "warn", "debug", "error"] as const) console[k] = () => {};
let failed = 0;
const check = (name: string, ok: boolean, detail = "") => {
  if (!ok) failed++;
  write(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`);
};

const { GET, PUT } = await import("../../src/app/api/settings/background-degradation/route.ts");
const { resolveBackgroundTaskRedirect } = await import(
  "../../open-sse/handlers/chatCore/backgroundRedirect.ts"
);
const { signDashboardSession } = await import("../../src/server/auth/dashboardSession.ts");

const cookie = `auth_token=${await signDashboardSession()}`;
const headers = { "content-type": "application/json", origin: "http://localhost", cookie };
async function put(body: unknown) {
  const res = await PUT(
    new Request("http://localhost/api/settings/background-degradation", {
      method: "PUT",
      headers,
      body: JSON.stringify(body),
    })
  );
  return { status: res.status, body: (await res.json().catch(() => null)) as any };
}
async function get() {
  const res = await GET(
    new Request("http://localhost/api/settings/background-degradation", { headers })
  );
  return { status: res.status, body: (await res.json().catch(() => null)) as any };
}
// What a chat request runs: a utility-shaped request with a system prompt.
const chatBody = {
  model: "gpt-4o",
  max_tokens: 2000,
  messages: [
    { role: "system", content: "Generate a short title for this conversation." },
    { role: "user", content: "hello" },
  ],
};
function chatDecision(): { ok: boolean; detail: string } {
  try {
    const r = resolveBackgroundTaskRedirect({ body: chatBody, headers: {}, model: "gpt-4o" });
    return { ok: true, detail: JSON.stringify(r) };
  } catch (error) {
    return { ok: false, detail: error instanceof Error ? error.message : String(error) };
  }
}

// The dashboard's save: the whole config without stats.
const shown = await get();
const { stats: _stats, ...persistable } = shown.body;
let res = await put({ ...persistable, enabled: true });
check("the dashboard save is accepted", res.status === 200, `status ${res.status}`);
check("the setting is on after it", (await get()).body?.enabled === true);
check("a chat request still decides", chatDecision().ok, chatDecision().detail);

for (const [label, bad] of [
  ["a number as pattern list", { enabled: true, detectionPatterns: 5 }],
  ["null as pattern list", { enabled: true, detectionPatterns: null }],
  ["a text as pattern list", { enabled: true, detectionPatterns: "title" }],
  ["a list as model map", { enabled: true, degradationMap: ["gpt-4o"] }],
  ["a number as model target", { enabled: true, degradationMap: { "gpt-4o": 5 } }],
] as const) {
  res = await put(bad);
  check(`${label} is refused with 400`, res.status === 400, `status ${res.status}`);
  const decision = chatDecision();
  check(`after ${label} a chat request still decides`, decision.ok, decision.detail);
  const after = await get();
  check(`after ${label} the settings still load`, after.status === 200, `status ${after.status}`);
}

res = await put({ enabled: false, degradationMap: { "gpt-4o": "gpt-4o-mini" } });
check(
  "a well-formed change is saved",
  res.status === 200 && (await get()).body?.enabled === false,
  `status ${res.status}`
);

write(failed ? `${failed} failed` : "all passed");
process.exit(failed ? 1 : 0);
