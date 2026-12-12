// Settings, Resilience, Blocked models: a value the settings route refuses is named in the error
// toast. The route's details carry `field` ("modelLockout.baseCooldownMs"); the card looked for
// `path`, found nothing, and the toast began with ": " and no field name.
// The card runs on page-hooks.mts; its save goes to the real settings route. In-process.
// Run from the repository root:
//   sh tests/checks/run.sh check-w2-lockout-field-label.mts
import { find, loadMessages, mount, settle, stubFetch, textOf } from "./page-hooks.mts";

const write = (line: string) => process.stdout.write(line + "\n");
for (const k of ["log", "info", "warn", "debug", "error"] as const) console[k] = () => {};
let failed = 0;
const check = (name: string, ok: boolean, detail = "") => {
  if (!ok) failed++;
  write(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`);
};
type Json = any;

const messages = loadMessages();
const words = messages.settings;
const { updateSettings } = await import("../../src/lib/db/settings.ts");
await updateSettings({ requireLogin: false });
const { useNotificationStore } = await import("../../src/store/notificationStore.ts");
const route = await import("../../src/app/api/settings/route.ts");
const { default: ModelLockoutCard } =
  await import("../../src/app/(dashboard)/dashboard/settings/components/ModelLockoutCard.tsx");

// The load gets fixed settings (the real GET also reads the machine id); the save goes to the
// real route.
const modelLockout = {
  enabled: true,
  errorCodes: [429],
  baseCooldownMs: 120000,
  maxCooldownMs: 1800000,
  maxBackoffSteps: 10,
  useExponentialBackoff: true,
};
const sent = stubFetch(async (req) => {
  if (req.method !== "PATCH") return { body: { modelLockout } };
  const res = await route.PATCH(
    new Request("http://localhost/api/settings", {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(req.body),
    })
  );
  return { status: res.status, body: (await res.json()) as Json };
});

async function saveWith(baseCooldownMs: number) {
  useNotificationStore.getState().clearAll();
  const page = mount(ModelLockoutCard);
  let tree: unknown = page.render();
  await settle();
  tree = page.render();
  const field = find(tree, (el) => el.props.label === words.modelLockoutBaseCooldown);
  // The card's NumberInput takes the number through onValueChange.
  field?.props.onValueChange(baseCooldownMs);
  tree = page.render();
  const save = find(
    tree,
    (el) => typeof el.props.onClick === "function" && textOf(el) === messages.common.save
  );
  await save?.props.onClick();
  await settle();
  const toast = useNotificationStore.getState().notifications.at(-1);
  return { found: !!field && !!save, toast };
}

{
  // 5000.5 is inside the card's range, so it goes to the route, which takes whole numbers only.
  const { found, toast } = await saveWith(5000.5);
  check("the field and the save button are on the card", found);
  check(
    "the route refused the value",
    sent.some((r) => r.method === "PATCH") && toast?.type === "error",
    toast?.type
  );
  check(
    "the error toast names the field",
    !!toast?.message.startsWith(`${words.modelLockoutBaseCooldown}: `),
    toast?.message
  );
}
{
  const { toast } = await saveWith(60000);
  check(
    "a whole value inside the range is saved as before",
    toast?.type === "success",
    toast?.message
  );
}

write(failed ? `\n${failed} FAILED` : "\nall passed");
process.exit(failed ? 1 : 0);
