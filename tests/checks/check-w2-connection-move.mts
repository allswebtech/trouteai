// The up and down arrows on a provider's account list swap the account with its neighbour
// in priority order. The list can be split into pages and narrowed by a filter or a search;
// an arrow must still pick the row next to the account, never one from another page.
// The panel is called as a function through the hook runner (its only hook is next-intl's
// useTranslations) and the arrows of the rows it builds are pressed; the pair handed to handleSwapPriority is read back. In-process, no server.
// Run from the repository root:
//   DATA_DIR=$(mktemp -d) npx tsx --tsconfig tsconfig.json tests/checks/check-w2-connection-move.mts
const write = (line: string) => process.stdout.write(line + "\n");
for (const k of ["log", "info", "warn", "debug", "error"] as const) console[k] = () => {};
let failed = 0;
const check = (name: string, ok: boolean, detail = "") => {
  if (!ok) failed++;
  write(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`);
};

const { hookRunner } = await import("./w2-hook-runner.mts");
const DIR = "../../src/app/(dashboard)/dashboard/providers/[id]/components";
const { default: ConnectionsListPanel } = await import(`${DIR}/ConnectionsListPanel.tsx`);
const { default: ConnectionRow } = await import(`${DIR}/ConnectionRow.tsx`);

type Conn = { id: string; name: string; priority: number; testStatus?: string; tag?: string };
const accounts: Conn[] = [
  { id: "alpha", name: "alpha", priority: 1 },
  { id: "bravo", name: "bravo", priority: 2, testStatus: "failed" },
  { id: "charlie", name: "charlie", priority: 3 },
  { id: "delta", name: "delta", priority: 4, testStatus: "failed" },
  { id: "echo", name: "echo", priority: 5 },
];

const noop = () => {};
const t = Object.assign((key: string, a?: unknown) => (typeof a === "string" ? a : key), {
  has: () => false,
});

function rowsOf(over: Record<string, unknown>, swaps: Array<[string, string | undefined]>) {
  const props: Record<string, unknown> = {
    connections: accounts.map((a) => ({ ...a })),
    providerId: "openai",
    isCcCompatible: false,
    isOAuth: false,
    codexGlobalServiceMode: "none",
    selectedIds: new Set<string>(),
    batchUpdating: null,
    batchRetesting: false,
    batchDeleting: false,
    batchTesting: false,
    retestingId: null,
    refreshingId: null,
    distributingProxies: false,
    healthFilter: "all",
    page: 0,
    accountSearch: "",
    PAGE_SIZE: 50,
    connProxyMap: {},
    proxyConfig: null,
    applyingCodexAuthId: null,
    exportingCodexAuthId: null,
    applyingClaudeAuthId: null,
    exportingClaudeAuthId: null,
    emailsVisible: true,
    setSelectedIds: noop,
    setPage: noop,
    setHealthFilter: noop,
    setAccountSearch: noop,
    deleteConfirm: { request: noop },
    handleSwapPriority: (a: { id: string }, b?: { id: string }) => swaps.push([a.id, b?.id]),
    cpaProviderEnabled: false,
    // The quota strip of each row (new with the dashboard layout): nothing cached, nothing loading.
    quotaByConnectionId: {},
    quotaRefreshingIds: new Set<string>(),
    quotaRefreshStates: {},
    gateConnectionFlow: noop,
    t,
    ...over,
  };
  for (const name of [
    "handleUpdateConnectionStatus",
    "handleToggleRateLimit",
    "handleToggleQuotaVisibility",
    "handleToggleClaudeExtraUsage",
    "handleToggleCliproxyapiMode",
    "handleToggleCodexLimit",
    "handleToggleProxyEnabled",
    "handleTogglePerKeyProxyEnabled",
    "handleRetestConnection",
    "handleRefreshToken",
    "handleRefreshQuota",
    "handleBatchSetActive",
    "handleBatchDeleteOpenModal",
    "handleBatchRetest",
    "handleToggleSelectOne",
    "handleToggleSelectAll",
    "handleDistributeProxies",
    "onOpenEditModal",
    "onOpenOAuth",
    "onSetProxyTarget",
    "onOpenApplyCodexModal",
    "onExportCodexAuthFile",
    "onOpenApplyClaudeModal",
    "onExportClaudeAuthFile",
  ]) {
    if (!(name in props)) props[name] = noop;
  }
  const rows: Array<{ id: string; onMoveUp: () => void; onMoveDown: () => void }> = [];
  const walk = (node: unknown): void => {
    if (Array.isArray(node)) return node.forEach(walk);
    if (!node || typeof node !== "object" || !("props" in node)) return;
    const el = node as { type: unknown; props: Record<string, any> };
    if (el.type === ConnectionRow) {
      rows.push({
        id: el.props.connection.id,
        onMoveUp: el.props.onMoveUp,
        onMoveDown: el.props.onMoveDown,
      });
      return;
    }
    walk(el.props.children);
  };
  walk(hookRunner(ConnectionsListPanel, props).render());
  return rows;
}

function press(over: Record<string, unknown>, id: string, arrow: "onMoveUp" | "onMoveDown") {
  const swaps: Array<[string, string | undefined]> = [];
  const row = rowsOf(over, swaps).find((r) => r.id === id);
  if (!row) return "row not shown";
  row[arrow]();
  return swaps.length ? `${swaps[0][0]}<->${swaps[0][1] ?? "none"}` : "no swap";
}

// The first page: rows match the full list, the arrows were right before as well.
check("page 1: charlie up swaps with bravo", press({}, "charlie", "onMoveUp") === "charlie<->bravo");
check("page 1: charlie down swaps with delta", press({}, "charlie", "onMoveDown") === "charlie<->delta");

// Two rows a page, the second page shows charlie and delta.
const page2 = { PAGE_SIZE: 2, page: 1 };
let got = press(page2, "delta", "onMoveUp");
check("page 2: delta up swaps with charlie, the row above it", got === "delta<->charlie", got);
got = press(page2, "charlie", "onMoveDown");
check("page 2: charlie down swaps with delta, the row below it", got === "charlie<->delta", got);

// The "Error" filter shows bravo and delta only. An arrow never reaches a row that is not
// next to the account: delta up gives its neighbour in priority order (charlie), as the
// tagged view of the same list does.
const errors = { healthFilter: "error" };
got = press(errors, "delta", "onMoveUp");
check("Error filter: delta up swaps with its neighbour charlie, not alpha", got === "delta<->charlie", got);
// A search for "e" shows charlie, delta and echo; echo is the third row, its up arrow is on.
got = press({ accountSearch: "e" }, "echo", "onMoveUp");
check("search for e: echo up swaps with delta", got === "echo<->delta", got);

// The tagged view used the full-list position already; it stays as it was.
const tagged = accounts.map((a) => ({ ...a, providerSpecificData: { tag: "shop" } }));
got = press({ connections: tagged, PAGE_SIZE: 2, page: 1 }, "delta", "onMoveUp");
check("tagged view, page 2: delta up swaps with charlie", got === "delta<->charlie", got);

write(failed ? `${failed} failed` : "all passed");
process.exit(failed ? 1 : 0);
