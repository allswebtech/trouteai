// Settings, Resilience: the page loads its settings once. The load effect listed the whole
// notification store (`notify`) among its dependencies; that object is new after every change of
// the store, so every toast on the dashboard, shown or closed, loaded the settings again. A failed
// load shows a toast and so loaded again at once, without end. A load after a save in one card gave
// every other card a new value, and each card then threw away its unsaved edits. Blocked models
// (ModelLockoutCard) had the same effect and lost its edits the same way.
// React renders a component again on every change of a store it reads; the check renders the page
// after each step, as React would. The pages run on page-hooks.mts; in-process, no server.
// Run from the repository root:
//   sh tests/checks/run.sh check-w2-resilience-reload.mts
import { find, loadMessages, mount, settle, stubFetch, type Sent } from "./page-hooks.mts";

const write = (line: string) => process.stdout.write(line + "\n");
for (const k of ["log", "info", "warn", "debug", "error"] as const) console[k] = () => {};
let failed = 0;
const check = (name: string, ok: boolean, detail = "") => {
  if (!ok) failed++;
  write(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`);
};
type Json = any;

const words = loadMessages().settings;
const { updateSettings } = await import("../../src/lib/db/settings.ts");
await updateSettings({ requireLogin: false });
const { useNotificationStore } = await import("../../src/store/notificationStore.ts");
const route = await import("../../src/app/api/resilience/route.ts");
const { default: ResilienceTab } =
  await import("../../src/app/(dashboard)/dashboard/settings/components/ResilienceTab.tsx");
const { default: ModelLockoutCard } =
  await import("../../src/app/(dashboard)/dashboard/settings/components/ModelLockoutCard.tsx");

const store = useNotificationStore.getState();
// The settings as the route gives them on a fresh install.
const resilience = (await (await route.GET()).json()) as Json;
const loads = (sent: Sent[], url: string) =>
  sent.filter((r) => r.url === url && r.method === "GET").length;
const named = (tree: unknown, name: string) =>
  find(tree, (el) => typeof el.type === "function" && el.type.name === name);

async function rounds(page: { render(): unknown }, n: number) {
  let tree: unknown;
  for (let i = 0; i < n; i++) {
    tree = page.render();
    await settle();
  }
  return page.render() ?? tree;
}

{
  store.clearAll();
  const sent = stubFetch(() => ({ status: 500, body: { error: "Failed" } }));
  await rounds(mount(ResilienceTab), 6);
  const n = loads(sent, "/api/resilience");
  check("Resilience: a failed load is asked once, not again after its own toast", n === 1, `${n}`);
  const errors = useNotificationStore.getState().notifications.filter((x) => x.type === "error");
  check("Resilience: the failed load shows its error toast", errors.length >= 1);
}
{
  store.clearAll();
  const sent = stubFetch(() => ({ body: resilience }));
  const page = mount(ResilienceTab);
  let tree = await rounds(page, 2);
  const before = named(tree, "ConnectionCooldownCard")?.props.value;
  const queue = named(tree, "RequestQueueCard");
  await queue?.props.onSave(queue.props.value);
  tree = await rounds(page, 3);
  const after = named(tree, "ConnectionCooldownCard")?.props.value;
  check(
    "Resilience: the save reached the route",
    sent.some((r) => r.method === "PATCH")
  );
  const n = loads(sent, "/api/resilience");
  check("Resilience: a save in one card does not load the settings again", n === 1, `${n}`);
  check(
    "Resilience: another card keeps its value after the save, so its unsaved edits stay",
    !!before && before === after
  );
  const id = store.info("Saved elsewhere");
  await rounds(page, 1);
  store.removeNotification(id);
  tree = await rounds(page, 2);
  const m = loads(sent, "/api/resilience");
  check("Resilience: a toast shown and closed does not load the settings again", m === 1, `${m}`);
  check(
    "Resilience: a card keeps its value after a toast",
    named(tree, "ConnectionCooldownCard")?.props.value === before
  );
}
{
  store.clearAll();
  const sent = stubFetch(() => ({ status: 500, body: { error: "Failed" } }));
  await rounds(mount(ModelLockoutCard), 6);
  const n = loads(sent, "/api/settings");
  check("Blocked models: a failed load is asked once, not again after its toast", n === 1, `${n}`);
}
{
  store.clearAll();
  const modelLockout = {
    enabled: true,
    errorCodes: [429],
    baseCooldownMs: 120000,
    maxCooldownMs: 1800000,
    maxBackoffSteps: 10,
    useExponentialBackoff: true,
  };
  const sent = stubFetch(() => ({ body: { modelLockout } }));
  const page = mount(ModelLockoutCard);
  let tree = await rounds(page, 2);
  const field = () => find(tree, (el) => el.props.label === words.modelLockoutBaseCooldown);
  // The kit number field takes the number through onValueChange.
  field()?.props.onValueChange(300000);
  tree = page.render();
  check("Blocked models: the typed value is in the field", field()?.props.value === 300000);
  const id = store.info("Saved elsewhere");
  await rounds(page, 1);
  store.removeNotification(id);
  tree = await rounds(page, 2);
  check(
    "Blocked models: the typed value stays when a toast is shown and closed",
    field()?.props.value === 300000,
    String(field()?.props.value)
  );
  const n = loads(sent, "/api/settings");
  check("Blocked models: the settings are loaded once", n === 1, `${n}`);
}

write(failed ? `\n${failed} FAILED` : "\nall passed");
process.exit(failed ? 1 : 0);
