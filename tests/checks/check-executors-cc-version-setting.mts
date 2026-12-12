// Claude subscription requests: the Claude Code client version an operator sets in the dashboard
// (setting `claudeCodeClientVersion`) is the one on the wire, in the User-Agent and on the
// billing line. Before, the executor no longer read the setting, so a pinned version was
// silently ignored. An empty or malformed setting falls back to the pinned version.
// Fake account and fake upstream; offline.
// Run from the repository root:
//   DATA_DIR=$(mktemp -d) npx tsx --tsconfig tsconfig.json tests/checks/check-executors-cc-version-setting.mts
const write = (line: string) => process.stdout.write(`${line}\n`);
for (const level of ["log", "info", "debug", "warn"] as const) console[level] = () => {};

const { DefaultExecutor } = await import("../../open-sse/executors/default.ts");
const { updateSettings } = await import("../../src/lib/db/settings.ts");
const { CLAUDE_CODE_CLIENT_VERSION } = await import("../../src/shared/constants/claudeCodeClient.ts");

let failed = 0;
const check = (name: string, ok: boolean, detail = "") => {
  if (!ok) failed++;
  write(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`);
};

type Sent = { headers: Record<string, string>; body: string };
let sent: Sent | null = null;
const answer = {
  id: "msg_example",
  type: "message",
  role: "assistant",
  model: "claude-sonnet-4-6",
  content: [{ type: "text", text: "ok" }],
  stop_reason: "end_turn",
  usage: { input_tokens: 3, output_tokens: 1 },
};
// The import loads the proxy layer, which replaces globalThis.fetch; the fake goes in after it.
globalThis.fetch = (async (_url: string, init?: RequestInit) => {
  const headers: Record<string, string> = {};
  new Headers(init?.headers as HeadersInit).forEach((v, k) => (headers[k.toLowerCase()] = v));
  sent = { headers, body: typeof init?.body === "string" ? init.body : "" };
  return new Response(JSON.stringify(answer), {
    status: 200,
    headers: { "Content-Type": "application/json" },
  });
}) as typeof fetch;

async function send(): Promise<Sent | null> {
  sent = null;
  const executor = new DefaultExecutor("claude");
  await executor.execute({
    model: "claude-sonnet-4-6",
    body: { model: "claude-sonnet-4-6", messages: [{ role: "user", content: "hi" }] },
    stream: false,
    credentials: { accessToken: "sk-ant-oat01-made-up", connectionId: "conn-example" },
    signal: new AbortController().signal,
    log: null,
    clientHeaders: {},
  } as never);
  return sent;
}

const userAgent = (s: Sent | null) => s?.headers["user-agent"] ?? "";
const billing = (s: Sent | null) => /cc_version=([0-9][^;]*);/.exec(s?.body ?? "")?.[1] ?? "";

{
  await updateSettings({ claudeCodeClientVersion: "2.1.500" });
  const s = await send();
  check("a request went out", s !== null);
  check(
    "the set version is in the User-Agent",
    userAgent(s) === "claude-cli/2.1.500 (external, cli)",
    userAgent(s)
  );
  check(
    "the set version is on the billing line",
    billing(s).startsWith("2.1.500."),
    billing(s)
  );
}

{
  await updateSettings({ claudeCodeClientVersion: "2.1.501" });
  const s = await send();
  check("a changed setting applies to the next request", userAgent(s).includes("/2.1.501 "), userAgent(s));
}

for (const [label, value] of [
  ["an empty setting", ""],
  ["a malformed setting", "2.1.x; injected"],
] as const) {
  await updateSettings({ claudeCodeClientVersion: value });
  const s = await send();
  check(
    `${label} falls back to the pinned version`,
    userAgent(s) === `claude-cli/${CLAUDE_CODE_CLIENT_VERSION} (external, cli)`,
    userAgent(s)
  );
}

write(failed === 0 ? "cc version setting: all passed" : `cc version setting: ${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
