// Dashboard > Health, the provider health matrix card. A custom (compatible) provider is named by
// its provider node, and the page and the autopilot card beside it show that name. The matrix
// card called getProviderDisplayName with the id alone, so every custom provider showed as
// "Compatible (openai)" or "Compatible (anthropic)" and two of them could not be told apart.
// The card reads the node map like its neighbours; a built-in provider keeps the name it had.
// In-process: the card source and the real name helpers. No server.
//   DATA_DIR=$(mktemp -d) npx tsx --tsconfig tsconfig.json tests/checks/check-w2-health-matrix-names.mts
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";

import { getProviderDisplayName } from "../../src/lib/display/names.ts";
import { resolveProviderName } from "../../src/lib/display/useProviderNodeMap.ts";

const write = (line: string) => process.stdout.write(line + "\n");
let failed = 0;
const check = (name: string, ok: boolean, detail = "") => {
  if (!ok) failed++;
  write(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`);
};

const source = fs.readFileSync(
  path.join(
    import.meta.dirname,
    "../../src/app/(dashboard)/dashboard/health/ProviderHealthMatrixCard.tsx"
  ),
  "utf8"
);

/** Index just past the bracket that closes the one opened at `open`. */
function closeOf(text: string, open: number): number {
  const pairs: Record<string, string> = { "(": ")", "{": "}", "[": "]" };
  const stack: string[] = [];
  for (let i = open; i < text.length; i++) {
    const c = text[i];
    if (pairs[c]) stack.push(pairs[c]);
    else if (c === stack[stack.length - 1]) {
      stack.pop();
      if (stack.length === 0) return i + 1;
    }
  }
  return -1;
}

// The provider name in the header row of each matrix entry.
const label = source.indexOf('className="truncate text-sm font-semibold text-text-main">');
const open = label < 0 ? -1 : source.indexOf("{", label);
const expr = open < 0 ? "" : source.slice(open + 1, closeOf(source, open) - 1);
check("the provider name of a matrix row is found", expr.length > 0, expr);

const card = source.slice(source.indexOf("export default function ProviderHealthMatrixCard"));
const nodeMapRead = /const nodeMap = useProviderNodeMap\(\);/.test(card);
check("the card reads the provider node map", nodeMapRead);

const customId = "openai-compatible-chat-" + "1b2c3d4e-" + "0000-4000-8000-00000000abcd";
const nodeMap = new Map([[customId, { name: "Made-up team gateway", prefix: "team" }]]);
const shown = (id: string) =>
  String(
    vm.runInNewContext(expr, {
      provider: { provider: id },
      nodeMap,
      getProviderDisplayName,
      resolveProviderName,
    })
  );

const custom = shown(customId);
check("a custom provider shows the name of its node", custom === "Made-up team gateway", custom);
const builtIn = shown("openai");
check(
  "a built-in provider shows the same name as before",
  builtIn === getProviderDisplayName("openai"),
  builtIn
);
const unknownNode = "anthropic-compatible-" + "2c3d4e5f-" + "0000-4000-8000-00000000abcd";
check(
  "a custom provider without a known node keeps the old label",
  shown(unknownNode) === getProviderDisplayName(unknownNode),
  shown(unknownNode)
);

process.exit(failed ? 1 : 0);
