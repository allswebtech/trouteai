// Settings, Resilience: saving a card without changing it must succeed. "Wait when a combo is
// paused" holds a 90 s longest wait by default and the runtime accepts up to 5 minutes, but the
// PATCH schema stopped at 30 s, so the page's own unchanged save answered 400. The check holds
// the three places together: the PATCH schema, the runtime normalizer (what a stored value
// means) and the page's number fields. Every card on a fresh install is saved unchanged through
// the real route; an out-of-range value still gets a 400 that names the field; a value saved
// before keeps its meaning. In-process, its own data folder, no server.
// Run from the repository root:
//   sh tests/checks/run.sh check-resilience-save-defaults.mts
import { find, findAll, loadMessages, mount, settle, stubFetch, type Sent } from "./page-hooks.mts";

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
const { invalidateDbCache } = await import("../../src/lib/db/readCache.ts");
const route = await import("../../src/app/api/resilience/route.ts");
const { updateResilienceSchema } = await import("../../src/shared/validation/schemas/settings.ts");
const { DEFAULT_RESILIENCE_SETTINGS } = await import("../../src/lib/resilience/settings.ts");
const { normalizeComboCooldownWaitSettings } =
  await import("../../src/lib/resilience/settings/normalize.ts");
const { errorMessageFromBody } = await import("../../src/shared/utils/fetchError.ts");
const { default: ResilienceTab } =
  await import("../../src/app/(dashboard)/dashboard/settings/components/ResilienceTab.tsx");

const store = useNotificationStore.getState();
const get = async () => {
  invalidateDbCache("settings");
  return (await (await route.GET()).json()) as Json;
};
const patch = async (body: unknown) => {
  const res = await route.PATCH(
    new Request("http://localhost/api/resilience", {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    })
  );
  return { status: res.status, body: (await res.json()) as Json };
};

// What the runtime accepts: the normalizer's ceilings, read by giving it values far too large.
const ceiling = normalizeComboCooldownWaitSettings(
  { enabled: true, maxWaitMs: 1e12, maxAttempts: 1e6, budgetMs: 1e12 },
  DEFAULT_RESILIENCE_SETTINGS.comboCooldownWait
);
const defaults = DEFAULT_RESILIENCE_SETTINGS.comboCooldownWait;

// ── The schema and the runtime agree ───────────────────────────────────────────
check(
  "the default combo wait passes the PATCH schema",
  updateResilienceSchema.safeParse({ comboCooldownWait: defaults }).success,
  `maxWaitMs ${defaults.maxWaitMs}`
);
for (const field of ["maxWaitMs", "maxAttempts", "budgetMs"] as const) {
  const top = ceiling[field];
  const atTop = updateResilienceSchema.safeParse({ comboCooldownWait: { [field]: top } }).success;
  const above = updateResilienceSchema.safeParse({
    comboCooldownWait: { [field]: top + 1 },
  }).success;
  check(
    `comboCooldownWait.${field}: the schema takes the runtime's ceiling and refuses one more`,
    atTop && !above,
    `ceiling ${top}`
  );
}
check(
  "comboCooldownWait.maxWaitMs: 0 (switch the wait off) still passes",
  updateResilienceSchema.safeParse({ comboCooldownWait: { maxWaitMs: 0 } }).success
);

// ── Every card saved unchanged through the real route answers 200 ───────────────
const fresh = await get();
{
  const r = await patch({ comboCooldownWait: fresh.comboCooldownWait });
  check(
    "route: saving the combo wait as loaded answers 200",
    r.status === 200,
    `status ${r.status}${r.status === 200 ? "" : `: ${errorMessageFromBody(r.body, "")}`}`
  );
}

store.clearAll();
const sent = stubFetch(async (req: Sent) => {
  if (req.url !== "/api/resilience") return { status: 404, body: { error: "not stubbed" } };
  if (req.method === "PATCH") return patch(req.body);
  return { body: await get() };
});
const page = mount(ResilienceTab);
let tree: unknown;
for (let i = 0; i < 3; i++) {
  tree = page.render();
  await settle();
}
tree = page.render();
const cards = findAll(
  tree,
  (el) =>
    typeof el.type === "function" &&
    typeof el.props.onSave === "function" &&
    el.props.value !== undefined
);
check("the page shows its resilience cards", cards.length >= 9, `${cards.length} cards`);
for (const card of cards) {
  const name = (card.type as { name?: string }).name || "card";
  const before = sent.length;
  let threw = "";
  try {
    await card.props.onSave(card.props.value);
  } catch (error) {
    threw = error instanceof Error ? error.message : String(error);
  }
  const patches = sent.slice(before).filter((r) => r.method === "PATCH");
  check(`${name}: an unchanged save is accepted`, !threw && patches.length === 1, threw);
}
{
  const errors = useNotificationStore.getState().notifications.filter((x) => x.type === "error");
  check(
    "no card showed an error toast",
    errors.length === 0,
    errors.map((x) => x.message).join(" | ")
  );
}

// ── The combo wait card: Edit, then Save without a change; its fields stop at the ceiling ──
{
  tree = page.render();
  const card = find(
    tree,
    (el) =>
      typeof el.type === "function" &&
      (el.type as { name?: string }).name === "ComboCooldownWaitCard"
  );
  check("the page shows the combo wait card", !!card);
  if (card) {
    const view = mount(card.type as (props: Json) => unknown, card.props);
    let inner = view.render();
    const actions = () => find(inner, (el) => typeof el.props.onEdit === "function");
    actions()?.props.onEdit();
    inner = view.render();
    const field = (label: string) =>
      find(inner, (el) => el.props.label === label && typeof el.props.onValueChange === "function");
    const limits: Array<[string, string, number]> = [
      ["maxWaitMs", words.resilienceComboCooldownMaxWaitMs, ceiling.maxWaitMs],
      ["maxAttempts", words.resilienceMaxAttempts, ceiling.maxAttempts],
      ["budgetMs", words.resilienceComboCooldownBudgetMs, ceiling.budgetMs],
    ];
    for (const [key, label, top] of limits) {
      const f = field(label);
      check(
        `combo wait card: the ${key} field goes from 0 to the runtime's ceiling`,
        f?.props.min === 0 && f?.props.max === top,
        `min ${f?.props.min}, max ${f?.props.max}, ceiling ${top}`
      );
    }
    const before = sent.length;
    let threw = "";
    try {
      await actions()?.props.onSave();
    } catch (error) {
      threw = error instanceof Error ? error.message : String(error);
    }
    const sentPatch = sent.slice(before).find((r) => r.method === "PATCH");
    check(
      "combo wait card: Edit, then Save without a change, is accepted",
      !threw && !!sentPatch,
      threw
    );
    check(
      "combo wait card: it sent the values it showed",
      JSON.stringify(sentPatch?.body?.comboCooldownWait) === JSON.stringify(card.props.value)
    );
  }
}

// ── An out-of-range value still gets a clear 400, and nothing is stored ────────
{
  const r = await patch({ comboCooldownWait: { maxWaitMs: ceiling.maxWaitMs + 1 } });
  const detail = r.body?.error?.details?.[0];
  check(
    "route: a longest wait above the ceiling answers 400",
    r.status === 400,
    `status ${r.status}`
  );
  check(
    "route: the 400 names the field",
    detail?.field === "comboCooldownWait.maxWaitMs" &&
      errorMessageFromBody(r.body, "").startsWith("comboCooldownWait.maxWaitMs:"),
    errorMessageFromBody(r.body, "")
  );
  const after = await get();
  check(
    "route: the refused value was not stored",
    after.comboCooldownWait.maxWaitMs === fresh.comboCooldownWait.maxWaitMs,
    `${after.comboCooldownWait.maxWaitMs}`
  );
}

// ── A value saved before keeps its meaning ──────────────────────────────────────
{
  await updateSettings({ resilienceSettings: { comboCooldownWait: { maxWaitMs: 20000 } } });
  let now = await get();
  check(
    "a stored 20 s longest wait still reads as 20 s",
    now.comboCooldownWait.maxWaitMs === 20000,
    `${now.comboCooldownWait.maxWaitMs}`
  );
  const r = await patch({ comboCooldownWait: now.comboCooldownWait });
  now = await get();
  check(
    "saving it unchanged keeps 20 s",
    r.status === 200 && now.comboCooldownWait.maxWaitMs === 20000,
    `status ${r.status}, ${now.comboCooldownWait.maxWaitMs}`
  );
  const top = await patch({ comboCooldownWait: { maxWaitMs: ceiling.maxWaitMs } });
  now = await get();
  check(
    "the ceiling itself can be saved and reads back",
    top.status === 200 && now.comboCooldownWait.maxWaitMs === ceiling.maxWaitMs,
    `status ${top.status}, ${now.comboCooldownWait.maxWaitMs}`
  );
  await updateSettings({
    resilienceSettings: { comboCooldownWait: { maxWaitMs: ceiling.maxWaitMs * 2 } },
  });
  now = await get();
  check(
    "a stored value above the ceiling is still read as the ceiling",
    now.comboCooldownWait.maxWaitMs === ceiling.maxWaitMs,
    `${now.comboCooldownWait.maxWaitMs}`
  );
}

write(failed ? `\n${failed} FAILED` : "\nall passed");
process.exit(failed ? 1 : 0);
