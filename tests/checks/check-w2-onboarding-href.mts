// The "Open provider details" link on the last step of the add-provider wizard opens the
// page of the provider that was just connected. The detail route /dashboard/providers/[id]
// reads [id] as a provider id: a catalog id ("openai") or a compatible node id
// ("openai-compatible-chat-..."), the same id the providers list links to. In-process, no server.
// Run from the repository root:
//   DATA_DIR=$(mktemp -d) npx tsx --tsconfig tsconfig.json tests/checks/check-w2-onboarding-href.mts
const write = (line: string) => process.stdout.write(line + "\n");
for (const k of ["log", "info", "warn", "debug", "error"] as const) console[k] = () => {};
let failed = 0;
const check = (name: string, ok: boolean, detail = "") => {
  if (!ok) failed++;
  write(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`);
};

const { buildProviderDetailsHref } =
  await import("../../src/app/(dashboard)/dashboard/providers/components/onboarding/providerOnboardingHref.ts");
const { resolveProviderCatalogEntry } = await import("../../src/lib/providers/catalog.ts");

const routeId = (href: string | null) =>
  href && href.startsWith("/dashboard/providers/")
    ? decodeURIComponent(href.slice("/dashboard/providers/".length))
    : null;

// An API-key connection to a catalog provider: the server gives the connection its own id.
const apiKeyConnection = {
  id: "conn-shop-1",
  provider: "openai",
  name: "OpenAI Primary",
};
const apiKeyHref = buildProviderDetailsHref(apiKeyConnection);
const apiKeyRoute = routeId(apiKeyHref);
check(
  "an API-key connection links to a page whose id the detail page resolves",
  apiKeyRoute !== null && resolveProviderCatalogEntry(apiKeyRoute) !== null,
  String(apiKeyHref)
);
check(
  "the link names the provider, not the connection",
  apiKeyHref === "/dashboard/providers/openai",
  String(apiKeyHref)
);

// A custom server: the connection belongs to the compatible node made a step before; the
// providers list opens such a node at /dashboard/providers/<node id>.
const nodeId = "openai-compatible-chat-shop";
const customHref = buildProviderDetailsHref({
  id: "conn-shop-2",
  provider: nodeId,
});
check(
  "a custom-server connection links to its compatible node page",
  customHref === `/dashboard/providers/${nodeId}`,
  String(customHref)
);

check("no connection gives no link", buildProviderDetailsHref(null) === null);
check(
  "a connection without a provider gives no link",
  buildProviderDetailsHref({ id: "conn-shop-1" }) === null
);

write(failed ? `${failed} failed` : "all passed");
process.exit(failed ? 1 : 0);
