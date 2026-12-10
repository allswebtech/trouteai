// Two passthrough/response fixes:
//   - buildClaudePassthroughToolNameMap maps a client tool declared `proxy_x` back from the
//     stripped `x` the native executor returns, unless the client also declared exactly `x` (the restorers match names exactly);
//   - Bedrock guardrail / content-filter stops map to content_filter and a context-window
//     overflow to length, instead of a clean stop.
// Run from the repository root:
//   DATA_DIR=$(mktemp -d) npx tsx --tsconfig tsconfig.json tests/checks/check-stream-tool-names-stop-reasons.mts
import {
  buildClaudePassthroughToolNameMap,
  restoreClaudePassthroughToolNames,
} from "../../open-sse/handlers/chatCore/passthroughToolNames.ts";
import { convertStopReason } from "../../open-sse/executors/bedrock.ts";

let failed = 0;
const check = (name: string, ok: boolean, detail = "") => {
  if (!ok) failed++;
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`);
};

const tool = (name: string) => ({ type: "function", function: { name } });

// ── proxy_ tool-name round trip ─────────────────────────────────────────────
{
  // A client-declared `proxy_search` comes back from the executor as the stripped `search`.
  const map = buildClaudePassthroughToolNameMap({ tools: [tool("proxy_search")] });
  check("proxy_x maps the oauth-prefixed name", map?.get("proxy_proxy_search") === "proxy_search");
  check(
    "proxy_x maps the stripped name back",
    map?.get("search") === "proxy_search",
    String(map?.get("search"))
  );
  const restored = restoreClaudePassthroughToolNames(
    { content: [{ type: "tool_use", name: "search" }] },
    map
  ) as { content: Array<{ name: string }> };
  check("stripped tool_use restored to proxy_search", restored.content[0].name === "proxy_search");
}
{
  // When the client also declared a plain `search`, the stripped alias must NOT be added,
  // or it would rename the real `search`.
  const map = buildClaudePassthroughToolNameMap({ tools: [tool("proxy_search"), tool("search")] });
  check(
    "stripped alias skipped when client declared the same name",
    map?.get("search") === undefined,
    String(map?.get("search"))
  );
}
{
  // A declared name that differs only in case cannot collide (the restorers match exactly):
  // `search` still maps home to `proxy_search`, and the declared `Search` is left alone.
  const map = buildClaudePassthroughToolNameMap({ tools: [tool("proxy_search"), tool("Search")] });
  check(
    "case-different declared name keeps the alias",
    map?.get("search") === "proxy_search",
    String(map?.get("search"))
  );
  const restored = restoreClaudePassthroughToolNames(
    {
      content: [
        { type: "tool_use", name: "search" },
        { type: "tool_use", name: "Search" },
      ],
    },
    map
  ) as { content: Array<{ name: string }> };
  check(
    "case-different names restored independently",
    restored.content[0].name === "proxy_search" && restored.content[1].name === "Search",
    restored.content.map((b) => b.name).join(",")
  );
}
{
  // A plain tool name declares no proxy alias.
  const map = buildClaudePassthroughToolNameMap({ tools: [tool("read")] });
  check(
    "plain tool: oauth prefix only",
    map?.get("proxy_read") === "read" && map?.get("read") === undefined
  );
}

// ── Bedrock stop reasons ────────────────────────────────────────────────────
check("tool_use -> tool_calls", convertStopReason("tool_use") === "tool_calls");
check("max_tokens -> length", convertStopReason("max_tokens") === "length");
check("end_turn -> stop", convertStopReason("end_turn") === "stop");
check(
  "content_filtered -> content_filter",
  convertStopReason("content_filtered") === "content_filter"
);
check(
  "guardrail_intervened -> content_filter",
  convertStopReason("guardrail_intervened") === "content_filter"
);
check(
  "model_context_window_exceeded -> length",
  convertStopReason("model_context_window_exceeded") === "length"
);
check("unknown -> stop", convertStopReason("whatever") === "stop");

if (failed > 0) {
  console.log(`FAIL  ${failed} tool-name / stop-reason check(s) failed`);
  process.exit(1);
}
console.log("PASS  check-stream-tool-names-stop-reasons");
