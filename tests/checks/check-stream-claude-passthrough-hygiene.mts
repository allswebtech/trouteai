// Native-Claude passthrough / dispatch hygiene on the stream lane:
//   - stripVersionedToolModelPrefix strips a leaked TRouteAI provider prefix from a tool's
//     `model`, both for versioned built-in types (last path segment) and for any tool whose
//     model starts with our own cc/ or claude/ prefix (exact prefix), leaving foreign nestings;
//   - resolveProviderUserAgentOverride ignores a stale claude-cli/X.Y.Z env User-Agent older
//     than the pinned Claude Code version (so the newest models are not rejected), but keeps a
//     newer claude-cli, a custom UA, and any override for a non-claude provider;
//   - stripUnpairedClaudeClientFields drops the auto-mode `safeguards` field unless its paired
//     dangerous-tool-use beta travels with the request;
//   - shouldDisableClaudeToolPrefix (chatCore's gate) turns the tool prefix off only for
//     first-party Anthropic, and the openai-to-claude translator honors the flag: bare tool
//     names with it, proxy_-prefixed without it.
// Fake data only; no network.
//   sh tests/checks/run.sh check-stream-claude-passthrough-hygiene.mts
for (const level of ["log", "info", "debug", "warn", "error"] as const) console[level] = () => {};

const { stripVersionedToolModelPrefix } = await import("../../open-sse/executors/base.ts");
const { resolveProviderUserAgentOverride } =
  await import("../../open-sse/executors/providerUserAgentOverride.ts");
const { stripUnpairedClaudeClientFields } =
  await import("../../open-sse/handlers/chatCore/passthroughHelpers.ts");
const { openaiToClaudeRequest, CLAUDE_OAUTH_TOOL_PREFIX } =
  await import("../../open-sse/translator/request/openai-to-claude.ts");
const { shouldDisableClaudeToolPrefix } =
  await import("../../open-sse/handlers/chatCore/claudeRequestGates.ts");
const { FORMATS } = await import("../../open-sse/translator/formats.ts");
const { getClaudeCodeClientVersion } =
  await import("../../src/shared/constants/claudeCodeClient.ts");

let failed = 0;
const check = (name: string, ok: boolean, detail = "") => {
  if (!ok) failed++;
  process.stdout.write(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}\n`);
};

// --- stripVersionedToolModelPrefix: routing prefix removed from tool models ---
{
  const tools: any[] = [
    { type: "bash_20250124", model: "cc/claude-opus-4-8" }, // versioned: last segment
    { type: "advisor_20260301", model: "kiro/a/b" }, // versioned with nesting: last segment
    { type: "custom", model: "cc/claude-opus-4-8" }, // non-versioned cc/: strip exactly cc/
    { type: "custom", model: "claude/foo/bar" }, // non-versioned claude/: strip exactly claude/
    { type: "custom", model: "openrouter/anthropic/claude" }, // foreign prefix: untouched
    { type: "custom", name: "x" }, // no model: untouched
    null,
  ];
  stripVersionedToolModelPrefix(tools);
  check("versioned strips to last segment", tools[0].model === "claude-opus-4-8");
  check("versioned with nesting → last segment", tools[1].model === "b");
  check("non-versioned cc/ strips exact prefix", tools[2].model === "claude-opus-4-8");
  check("non-versioned claude/ strips exact prefix", tools[3].model === "foo/bar");
  check("foreign prefix untouched", tools[4].model === "openrouter/anthropic/claude");
  check("missing model untouched", tools[5].model === undefined && tools[5].name === "x");
  check("null entry tolerated", tools[6] === null);
  check("non-array is a no-op", (stripVersionedToolModelPrefix(undefined as any), true));
}

// --- resolveProviderUserAgentOverride: stale Claude CLI user agent skipped ---
{
  const pinned = getClaudeCodeClientVersion();
  check(
    "stale claude-cli ignored for claude",
    resolveProviderUserAgentOverride("claude", "claude-cli/2.0.0") === null,
    `pinned=${pinned}`
  );
  check(
    "claude-cli at pinned kept (not older)",
    resolveProviderUserAgentOverride("claude", `claude-cli/${pinned}`) === `claude-cli/${pinned}`
  );
  check(
    "newer claude-cli kept",
    resolveProviderUserAgentOverride("claude", "claude-cli/99.0.0") === "claude-cli/99.0.0"
  );
  check(
    "custom UA kept for claude",
    resolveProviderUserAgentOverride("claude", "my-agent/2.0") === "my-agent/2.0"
  );
  check(
    "stale claude-cli kept for non-claude provider",
    resolveProviderUserAgentOverride("openai", "claude-cli/1.0.0") === "claude-cli/1.0.0"
  );
  check("undefined → null", resolveProviderUserAgentOverride("claude", undefined) === null);
  check("blank → null", resolveProviderUserAgentOverride("claude", "   ") === null);
  check(
    "provider match is case-insensitive",
    resolveProviderUserAgentOverride("Claude", "claude-cli/1.0.0") === null
  );
}

// --- stripUnpairedClaudeClientFields: safeguards only with their beta ---
{
  const PAIR = "dangerous-tool-use-2026-09-03";
  const withSafeguards = () => ({ model: "m", safeguards: { enabled: true }, messages: [] });

  const noBeta = withSafeguards();
  stripUnpairedClaudeClientFields(noBeta, { "anthropic-beta": "context-1m-2025-08-07" });
  check("safeguards dropped without paired beta", !("safeguards" in noBeta));

  const withPair = withSafeguards();
  stripUnpairedClaudeClientFields(withPair, { "anthropic-beta": PAIR });
  check("safeguards kept with paired beta", "safeguards" in withPair);

  const headersObj = withSafeguards();
  const h = new Headers();
  h.set("Anthropic-Beta", `x,${PAIR},y`);
  stripUnpairedClaudeClientFields(headersObj, h);
  check("Headers object + mixed list keeps safeguards", "safeguards" in headersObj);

  const noHeaders = withSafeguards();
  stripUnpairedClaudeClientFields(noHeaders, null);
  check("no headers → safeguards dropped", !("safeguards" in noHeaders));

  const noField: Record<string, unknown> = { model: "m", messages: [] };
  stripUnpairedClaudeClientFields(noField, null);
  check("missing safeguards → no throw, body intact", noField.model === "m");
}

// --- tool prefix: only for first-party Anthropic ---
check(
  "prefix off for first-party claude",
  shouldDisableClaudeToolPrefix(FORMATS.CLAUDE, "claude") === true
);
for (const other of ["anthropic", "anthropic-compatible-cc-x", "anthropic-compatible-y", "kiro"]) {
  check(
    `prefix stays on for ${other}`,
    shouldDisableClaudeToolPrefix(FORMATS.CLAUDE, other) === false
  );
}
check(
  "prefix flag untouched for a non-Claude target",
  shouldDisableClaudeToolPrefix(FORMATS.OPENAI, "claude") === false
);
check(
  "no provider → prefix stays on",
  shouldDisableClaudeToolPrefix(FORMATS.CLAUDE, undefined) === false
);
// chatCore now sets _disableToolPrefix only for first-party Anthropic; every other Claude-wire
// target keeps the prefix so a client's own tool name cannot collide with Claude's namespace.
{
  const body = () => ({
    model: "claude-sonnet-5",
    messages: [{ role: "user", content: "hi" }],
    tools: [
      {
        type: "function",
        function: { name: "web_fetch", description: "d", parameters: { type: "object" } },
      },
    ],
  });

  const prefixed = openaiToClaudeRequest("claude-sonnet-5", body(), false) as any;
  const prefixedName = prefixed?.tools?.[0]?.name;
  check(
    "without _disableToolPrefix the client tool is prefixed",
    prefixedName === `${CLAUDE_OAUTH_TOOL_PREFIX}web_fetch`,
    String(prefixedName)
  );

  const bare = openaiToClaudeRequest(
    "claude-sonnet-5",
    { ...body(), _disableToolPrefix: true },
    false
  ) as any;
  const bareName = bare?.tools?.[0]?.name;
  check(
    "with _disableToolPrefix the client tool is bare",
    bareName === "web_fetch",
    String(bareName)
  );
}

process.stdout.write(failed === 0 ? "PASS  all\n" : `FAIL  ${failed} case(s)\n`);
process.exit(failed === 0 ? 0 : 1);
