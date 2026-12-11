// An update that names one field changes only that field. The update schemas of reasoning
// routing rules and of saved proxies are `.partial()` copies of schemas with defaults, and Zod 4
// fills a default even inside an optional field: switching a rule off (the dashboard sends only
// `enabled`) reset its effort mode, target, budget action, tags and priority, and renaming a
// proxy set it active again and its address family back to auto.
//   DATA_DIR=$(mktemp -d) npx tsx --tsconfig tsconfig.json tests/checks/check-w2-partial-defaults.mts
import {
  createProxyRegistrySchema,
  createReasoningRoutingRuleSchema,
  updateProxyRegistrySchema,
  updateReasoningRoutingRuleSchema,
} from "../../src/shared/validation/schemas.ts";

const write = (line: string) => process.stdout.write(line + "\n");
let failed = 0;
const check = (name: string, ok: boolean, detail = "") => {
  if (!ok) failed++;
  write(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`);
};

// ── reasoning routing rules: the PATCH route merges `{ ...existing, ...parsed.data }`
//    (src/app/api/settings/reasoning-routing-rules/[id]/route.ts) ──
const existingRule = createReasoningRoutingRuleSchema.parse({
  name: "shop rule",
  description: "keeps the shop on high effort",
  scope: "model",
  modelPattern: "claude-*",
  sourceEffort: "missing",
  requestTags: ["shop"],
  tagMatchMode: "all",
  effortMode: "force",
  targetEffort: "high",
  targetKind: "model",
  targetModel: "alpha/model-x",
  budgetAction: "set",
  budgetTokens: 4000,
  priority: 7,
  enabled: true,
});

const toggle = updateReasoningRoutingRuleSchema.safeParse({ enabled: false });
check(
  "switching a rule off parses to the one field sent",
  toggle.success && JSON.stringify(toggle.data) === '{"enabled":false}',
  toggle.success ? JSON.stringify(toggle.data) : "refused"
);
const merged = { ...existingRule, ...(toggle.success ? toggle.data : {}) };
check(
  "the switched-off rule keeps its settings",
  merged.enabled === false &&
    merged.effortMode === "force" &&
    merged.targetKind === "model" &&
    merged.budgetAction === "set" &&
    merged.priority === 7 &&
    merged.tagMatchMode === "all" &&
    merged.sourceEffort === "missing" &&
    JSON.stringify(merged.requestTags) === '["shop"]' &&
    merged.description === "keeps the shop on high effort",
  `effortMode=${merged.effortMode} targetKind=${merged.targetKind} budgetAction=${merged.budgetAction} priority=${merged.priority}`
);
check(
  "an empty rule update is refused",
  updateReasoningRoutingRuleSchema.safeParse({}).success === false
);
const fullEdit = updateReasoningRoutingRuleSchema.safeParse({
  name: "shop rule 2",
  effortMode: "default",
  targetEffort: "low",
  priority: 3,
});
check(
  "a rule edit keeps the fields it sends",
  fullEdit.success &&
    fullEdit.data.name === "shop rule 2" &&
    fullEdit.data.effortMode === "default" &&
    fullEdit.data.priority === 3,
  fullEdit.success ? JSON.stringify(fullEdit.data) : "refused"
);
check(
  "a new rule still gets its defaults",
  JSON.stringify(createReasoningRoutingRuleSchema.parse({ name: "n", scope: "global" })) ===
    '{"name":"n","description":"","scope":"global","sourceEffort":"any","requestTags":[],' +
      '"tagMatchMode":"any","effortMode":"inherit","targetKind":"keep","budgetAction":"preserve",' +
      '"priority":0,"enabled":true}'
);

// ── saved proxies: the handler drops only undefined keys before it writes
//    (src/lib/api/proxyRegistryRouteHandlers.ts handleProxyUpdate) ──
const rename = updateProxyRegistrySchema.safeParse({ id: "proxy-1", name: "shop proxy" });
const changes = rename.success
  ? Object.fromEntries(
      Object.entries(rename.data).filter(([key, v]) => key !== "id" && v !== undefined)
    )
  : {};
check(
  "renaming a proxy changes only its name",
  JSON.stringify(changes) === '{"name":"shop proxy"}',
  JSON.stringify(changes)
);
const statusEdit = updateProxyRegistrySchema.safeParse({
  id: "proxy-1",
  status: "inactive",
  family: "ipv6",
});
check(
  "a proxy edit keeps the status and family it sends",
  statusEdit.success && statusEdit.data.status === "inactive" && statusEdit.data.family === "ipv6"
);
check(
  "a proxy update with a wrong status is refused",
  updateProxyRegistrySchema.safeParse({ id: "proxy-1", status: "paused" }).success === false
);
// A new proxy: the schema leaves status out when none is sent, and the database write stores
// "active" (src/lib/db/proxies.ts); family and type keep their schema defaults.
const { createProxy } = await import("../../src/lib/db/proxies.ts");
const created = (await createProxy(
  createProxyRegistrySchema.parse({ name: "p", host: "proxy.example", port: 8080 })
)) as { status?: string; family?: string; type?: string } | null;
check(
  "a new proxy still gets active, auto and http",
  created?.status === "active" && created?.family === "auto" && created?.type === "http",
  `${created?.status} ${created?.family} ${created?.type}`
);

if (failed) process.exitCode = 1;
