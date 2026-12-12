// The gateway makes no outbound call when it starts. The provider registry builds the default
// headers of GitHub Copilot, GitHub Enterprise Copilot, Codex and AgentRouter at module load; those
// headers come from the pinned client versions and never start the npm or GitHub version lookup.
// The lookup stays on the request path: the getters a real upstream request to that provider
// calls still start it (answered here by a stand-in, no network). Run from the repository root:
//   sh tests/checks/run.sh check-osse-core-start-offline.mts
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

for (const level of ["log", "info", "debug", "warn"] as const) console[level] = () => {};
let failed = 0;
const check = (name: string, ok: boolean, detail = "") => {
  if (!ok) failed++;
  process.stdout.write(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}\n`);
};

// Every fetch is recorded and answered 404 here; a socket that still leaves the computer is
// refused and logged by no-network.mjs into this file.
const fetched: string[] = [];
globalThis.fetch = (async (input: unknown) => {
  fetched.push(String(input instanceof Request ? input.url : input));
  return new Response("{}", { status: 404 });
}) as typeof fetch;
const netLog = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "registry-offline-")), "net.log");
process.env.NO_NETWORK_LOG = netLog;
delete process.env.GITHUB_COPILOT_CLI_VERSION;
delete process.env.CODEX_CLIENT_VERSION;
const settle = () => new Promise((resolve) => setTimeout(resolve, 100));

const registry = await import("../../open-sse/config/providers/index.ts");
await import("../../open-sse/executors/index.ts");
await settle();
const leftAtStart = [
  ...fetched,
  ...(fs.existsSync(netLog) ? fs.readFileSync(netLog, "utf8").trim().split("\n") : []),
].filter(Boolean);
check(
  "loading the registry and the executors sends no request",
  leftAtStart.length === 0,
  leftAtStart.slice(0, 3).join(", ")
);

const { GITHUB_COPILOT_CLI_VERSION, getGitHubCopilotChatHeaders } =
  await import("../../open-sse/config/providerHeaderProfiles.ts");
const { DEFAULT_CODEX_CLIENT_VERSION, getCodexDefaultHeaders } =
  await import("../../open-sse/config/codexClient.ts");
const providers = (registry as { REGISTRY?: Record<string, { headers?: Record<string, string> }> })
  .REGISTRY;
check("the registry table is exported", !!providers && typeof providers === "object");
const github = providers?.github?.headers ?? {};
const ghe = providers?.["ghe-copilot"]?.headers ?? {};
const codex = providers?.codex?.headers ?? {};
check(
  "GitHub Copilot's registry headers carry the pinned CLI version",
  github["editor-version"] === `copilot/${GITHUB_COPILOT_CLI_VERSION}` &&
    String(github["user-agent"]).startsWith(`copilot/${GITHUB_COPILOT_CLI_VERSION} `),
  JSON.stringify({ ev: github["editor-version"], ua: github["user-agent"] })
);
check(
  "GitHub Enterprise Copilot's registry headers have the same shape",
  ghe["editor-version"] === github["editor-version"] &&
    ghe["copilot-integration-id"] === github["copilot-integration-id"],
  JSON.stringify(ghe["editor-version"])
);
check(
  "Codex's registry headers carry the pinned client version",
  codex.Version === DEFAULT_CODEX_CLIENT_VERSION &&
    String(codex["User-Agent"]).startsWith(`codex-cli/${DEFAULT_CODEX_CLIENT_VERSION} `),
  JSON.stringify(codex)
);

// The request path: the live getters start the lookups (each answered 404, so the pin stays).
const copilotHeaders = getGitHubCopilotChatHeaders();
const codexHeaders = getCodexDefaultHeaders();
await settle();
check(
  "a Copilot request's headers start the CLI version lookup",
  fetched.some((url) => url.includes("registry.npmjs.org/@github/copilot")),
  fetched.join(", ")
);
check(
  "a Codex request's headers start the client version lookup",
  fetched.some((url) => /openai\/codex|@openai%2Fcodex/.test(url)),
  fetched.join(", ")
);
check(
  "a failed lookup keeps the pins on the request path",
  copilotHeaders["editor-version"] === `copilot/${GITHUB_COPILOT_CLI_VERSION}` &&
    codexHeaders.Version === DEFAULT_CODEX_CLIENT_VERSION &&
    getCodexDefaultHeaders().Version === DEFAULT_CODEX_CLIENT_VERSION
);
const before = fetched.length;
getGitHubCopilotChatHeaders();
getCodexDefaultHeaders();
await settle();
check(
  "a failed lookup is not asked again on the next request",
  fetched.length === before,
  fetched.slice(before).join(", ")
);
process.exit(failed ? 1 : 0);
