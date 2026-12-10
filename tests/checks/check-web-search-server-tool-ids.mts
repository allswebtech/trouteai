// The ids of the web search and web fetch calls TRouteAI runs itself (srvtoolu_...) have only the
// characters Anthropic accepts for a server tool id (^srvtoolu_[a-zA-Z0-9_]+$), so a conversation
// that carries them goes on to an Anthropic model in a combo without a 400. No network.
//   sh tests/checks/run.sh check-web-search-server-tool-ids.mts
for (const level of ["log", "info", "debug", "warn"] as const) console[level] = () => {};
const { newServerToolUseId } = await import("../../src/sse/handlers/webSearchEmulation.ts");

let failed = 0;
const check = (name: string, ok: boolean, detail = "") => {
  if (!ok) failed++;
  process.stdout.write(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}\n`);
};

const ANTHROPIC = /^srvtoolu_[a-zA-Z0-9_]+$/;
const ids = Array.from({ length: 5000 }, () => newServerToolUseId());
const bad = ids.filter((id) => !ANTHROPIC.test(id));
check(
  "5000 server tool ids all match Anthropic's pattern",
  bad.length === 0,
  bad.slice(0, 3).join(" ")
);
check("each id is new", new Set(ids).size === ids.length);
check(
  "24 random characters after the prefix",
  ids.every((id) => id.length === 9 + 24)
);

process.exit(failed ? 1 : 0);
