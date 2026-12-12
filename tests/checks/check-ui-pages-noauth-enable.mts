// Providers page, keyless providers: the settings route switches a keyless provider on only when
// the save names it (enableNoAuthProvider); the blocked list alone leaves it off. Enable on the
// provider list, Enable all, and the switch on a provider's own page must therefore name the
// provider, one save per provider. Disable sends the list only. A failure part-way through Enable
// all shows what the server took. In-process, no server: the components run on page-hooks.mts.
// Run from the repository root:
//   sh tests/checks/run.sh check-ui-pages-noauth-enable.mts
import { find, mount, settle, stubFetch } from "./page-hooks.mts";

const write = (line: string) => process.stdout.write(line + "\n");
for (const k of ["log", "info", "warn", "debug", "error"] as const) console[k] = () => {};
let failed = 0;
const check = (name: string, ok: boolean, detail = "") => {
  if (!ok) failed++;
  write(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`);
};

const P = "src/app/(dashboard)/dashboard/providers";
const { default: NoAuthProvidersSection } = await import(
  `../../${P}/components/NoAuthProvidersSection.tsx`
);
const { default: NoAuthProviderControls } = await import(
  `../../${P}/[id]/components/NoAuthProviderControls.tsx`
);

const entry = (providerId: string) => ({
  providerId,
  provider: { name: providerId },
  stats: {},
  toggleAuthType: "noauth",
});
const patches = (sent: { method: string; url: string; body: any }[]) =>
  sent.filter((r) => r.method === "PATCH" && r.url === "/api/settings").map((r) => r.body);

async function section(blocked: string[], failAt = 0) {
  let n = 0;
  const sent = stubFetch((req) => {
    if (req.method !== "PATCH") return { body: {} };
    n++;
    if (failAt && n === failAt) return { status: 500, body: { error: { message: "refused" } } };
    return { body: { blockedProviders: req.body.blockedProviders } };
  });
  const shown: string[][] = [];
  const errors: string[] = [];
  const toggled: string[] = [];
  const props = {
    visibleEntries: [entry("shown-one")],
    count: { configured: 0, total: 3 },
    blockedEntries: blocked.map(entry),
    blockedProviders: blocked,
    onBlockedChange: (next: string[]) => shown.push(next),
    onError: (m: string) => errors.push(m),
    testingMode: null,
    onBatchTest: () => {},
    onToggleProvider: (id: string, _kind: string, active: boolean) =>
      toggled.push(`${id}:${active}`),
  };
  const tree = mount(NoAuthProvidersSection as never, props).render();
  // The Enable all / Disable all buttons sit in the section header's actions.
  const header = find(tree, (el) => el.props.actions !== undefined);
  const bulk = find(header?.props.actions, (el) => typeof el.props.onEnableAll === "function");
  return { sent, shown, errors, toggled, bulk };
}

{
  const s = await section(["kl-alpha", "kl-beta"]);
  await s.bulk?.props.onEnableAll();
  await settle();
  const bodies = patches(s.sent);
  check("Enable all saves once per provider", bodies.length === 2, JSON.stringify(bodies));
  check(
    "each save names its provider",
    bodies[0]?.enableNoAuthProvider === "kl-alpha" && bodies[1]?.enableNoAuthProvider === "kl-beta",
    bodies.map((b) => b.enableNoAuthProvider).join(",")
  );
  check(
    "the second save starts from the first one's answer",
    JSON.stringify(bodies[1]?.blockedProviders) === JSON.stringify([]),
    JSON.stringify(bodies[1]?.blockedProviders)
  );
  check(
    "the page ends with both on",
    JSON.stringify(s.shown.at(-1)) === JSON.stringify([]) && s.errors.length === 0,
    JSON.stringify(s.shown)
  );
}
{
  const s = await section(["kl-alpha", "kl-beta"], 2);
  await s.bulk?.props.onEnableAll();
  await settle();
  check("a refused second save is reported", s.errors.length === 1 && s.errors[0] === "refused", s.errors.join(","));
  check(
    "the page shows what the server took: the first on, the second still off",
    JSON.stringify(s.shown.at(-1)) === JSON.stringify(["kl-beta"]),
    JSON.stringify(s.shown.at(-1))
  );
}
{
  const s = await section(["kl-alpha"]);
  await s.bulk?.props.onDisableAll();
  await settle();
  const bodies = patches(s.sent);
  check(
    "Disable all sends the list once, without naming a provider to switch on",
    bodies.length === 1 &&
      !("enableNoAuthProvider" in bodies[0]) &&
      bodies[0].blockedProviders.includes("shown-one"),
    JSON.stringify(bodies)
  );
}

// A provider's own page.
{
  const sent = stubFetch((req) =>
    req.method === "GET"
      ? { body: { blockedProviders: ["kl-alpha"] } }
      : { body: { blockedProviders: req.body.blockedProviders } }
  );
  const page = mount(NoAuthProviderControls as never, {
    providerId: "kl-alpha",
    providerName: "Alpha",
    providerProxy: null,
    onConfigureProviderProxy: () => {},
  });
  page.render();
  await settle();
  let tree = page.render();
  const card = () => find(tree, (el) => typeof el.props.onEnabledChange === "function");
  check("the provider page starts with the provider off", card()?.props.enabled === false);
  await card()?.props.onEnabledChange(true);
  await settle();
  tree = page.render();
  let bodies = patches(sent);
  check(
    "turning it on names the provider",
    bodies.length === 1 && bodies[0].enableNoAuthProvider === "kl-alpha",
    JSON.stringify(bodies)
  );
  check("the switch shows on", card()?.props.enabled === true);
  await card()?.props.onEnabledChange(false);
  await settle();
  bodies = patches(sent);
  check(
    "turning it off sends the list only",
    bodies.length === 2 &&
      !("enableNoAuthProvider" in bodies[1]) &&
      bodies[1].blockedProviders.includes("kl-alpha"),
    JSON.stringify(bodies[1])
  );
}

write(failed ? `\n${failed} FAILED` : "\nall passed");
process.exit(failed ? 1 : 0);
