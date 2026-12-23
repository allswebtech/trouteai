// Dashboard fixes of ours that the new pages had lost, checked on the pages' own code:
// - Endpoint: the custom system prompt (it goes into every request) is saved once typing stops,
//   saves run one after another so the newest value lands last, a refused save puts back the last
//   saved value and says so, and the on/off switch goes back when its save is refused.
// - Runtime: the health route sends model lockouts as a list and the quota monitor sends the used
//   share as lastQuotaPercent; the page names lockouts by provider and model and shows "% left".
// - Combos: a step can be turned off and on again; a step turned off keeps its place.
// - Budget: applying a template to keys reports a failure when a save is refused.
// In-process, no server. Run from the repository root:
//   sh tests/checks/run.sh check-ui-pages-restored-fixes.mts
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import { pathToFileURL } from "node:url";
import { transformSync } from "esbuild";
import { find, mount, settle, stubFetch, type Sent } from "./page-hooks.mts";

const dataDir = process.env.DATA_DIR;
if (!dataDir) throw new Error("DATA_DIR must be set");

const write = (line: string) => process.stdout.write(line + "\n");
for (const k of ["log", "info", "warn", "debug", "error"] as const) console[k] = () => {};
let failed = 0;
const check = (name: string, ok: boolean, detail = "") => {
  if (!ok) failed++;
  write(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`);
};
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
const D = "src/app/(dashboard)/dashboard";

// ── Endpoint: the custom system prompt ─────────────────────────────────────────────────────────
{
  // The page reads its own address from window.location.
  (globalThis as { window?: unknown }).window ??= {
    location: { origin: "http://localhost:20207", pathname: "/dashboard/endpoint", hostname: "localhost" },
    addEventListener: () => {},
    removeEventListener: () => {},
  };
  const { useNotificationStore } = await import("../../src/store/notificationStore.ts");
  const { default: EndpointPage } = await import(`../../${D}/endpoint/EndpointPageClient.tsx`);
  let refuse = false;
  let slowFirst = true;
  const sent = stubFetch(async (req: Sent) => {
    if (req.url === "/api/settings" && req.method === "GET") {
      return { body: { customSystemPromptEnabled: true, customSystemPrompt: "old" } };
    }
    if (req.url === "/api/settings" && req.method === "PATCH") {
      if (slowFirst && "customSystemPrompt" in req.body) {
        slowFirst = false;
        await wait(1000);
      }
      return refuse
        ? { status: 400, body: { error: { message: "Prompt refused" } } }
        : { body: {} };
    }
    return { body: {} };
  });
  const prompts = () =>
    sent.filter((r) => r.method === "PATCH" && "customSystemPrompt" in r.body).map((r) => r.body.customSystemPrompt);
  const page = mount(EndpointPage as never, { machineId: "m1" });
  page.render();
  await settle();
  let tree = page.render();
  await settle();
  tree = page.render();
  const field = () =>
    find(tree, (el) => el.props.type === "text" && typeof el.props.onChange === "function" && "value" in el.props && el.props.className === "w-64");
  check("the prompt field shows the saved prompt", field()?.props.value === "old", String(field()?.props.value));

  for (const value of ["n", "ne", "new"]) {
    field()?.props.onChange({ target: { value } });
    tree = page.render();
  }
  check("nothing is saved while typing", prompts().length === 0, JSON.stringify(prompts()));
  await wait(700);
  check("one save after typing stops, with the whole prompt", JSON.stringify(prompts()) === '["new"]', JSON.stringify(prompts()));
  // The first save is still on its way (slow); a newer value is typed and its timer fires.
  field()?.props.onChange({ target: { value: "newest" } });
  tree = page.render();
  await wait(700);
  check("the newer save waits for the one on its way", JSON.stringify(prompts()) === '["new"]', JSON.stringify(prompts()));
  await wait(400);
  await settle();
  check("then the newest value is saved last", JSON.stringify(prompts()) === '["new","newest"]', JSON.stringify(prompts()));

  useNotificationStore.getState().clearAll();
  refuse = true;
  field()?.props.onChange({ target: { value: "bad" } });
  tree = page.render();
  await wait(700);
  await settle();
  tree = page.render();
  check("a refused save puts back the last saved prompt", field()?.props.value === "newest", String(field()?.props.value));
  const errors = useNotificationStore.getState().notifications.filter((n) => n.type === "error");
  check("and says why", errors.some((n) => String(n.message).includes("Prompt refused")), errors.map((n) => n.message).join("; "));

  const toggle = () =>
    find(tree, (el) => typeof el.props.onChange === "function" && typeof el.props.checked === "boolean" && el.props.size === "sm" && el.props.checked === true);
  const before = toggle();
  await before?.props.onChange(false);
  await settle();
  tree = page.render();
  const onOff = sent.filter((r) => r.method === "PATCH" && "customSystemPromptEnabled" in r.body);
  check("turning the prompt off sends its save", onOff.length === 1 && onOff[0].body.customSystemPromptEnabled === false);
  check("a refused switch goes back on", !!toggle(), "the switch stayed off");
}

// ── Runtime: lockouts and quota figures ────────────────────────────────────────────────────────
{
  const source = fs.readFileSync(`${D}/runtime/RuntimePageClient.tsx`, "utf8");
  const from = source.indexOf("function shortId(");
  const to = source.indexOf("function pushFeed(");
  const helpers = source.slice(from, to);
  const { code } = transformSync(`${helpers}\nexport { toPageHealth };`, { loader: "ts", format: "esm" });
  const file = path.join(dataDir, "ui-pages-runtime-health.mjs");
  fs.writeFileSync(file, code);
  const { toPageHealth } = await import(pathToFileURL(file).href);
  const health = toPageHealth({
    lockouts: [
      { provider: "openai", model: "gpt-4o", connectionId: "conn-abcdefghij", reason: "rate" },
      { provider: "anthropic", model: "claude", reason: "quota" },
      { provider: "anthropic", model: "claude", reason: "again" },
    ],
    quotaMonitor: { monitors: [{ accountId: "alpha", status: "warning", lastQuotaPercent: 0.85 }] },
  });
  const keys = Object.keys(health.lockouts);
  check(
    "lockouts are named by provider, model and account, not by their place in the list",
    keys.length === 3 && keys[0] === "openai/gpt-4o · conn-abc…" &&
      keys[1] === "anthropic/claude" &&
      keys[2] === "anthropic/claude · 2" &&
      !keys.includes("0"),
    keys.join(" | ")
  );
  check("the quota row gets the share left", Math.round(health.quotaMonitor.monitors[0].remainingPercent) === 15);
  check("a lockout record as before stays as it is", JSON.stringify(toPageHealth({ lockouts: { a: { reason: "x" } } }).lockouts) === '{"a":{"reason":"x"}}');
  check("no answer gives no figures", toPageHealth(null) === null && toPageHealth("x") === null);
  check(
    "the page reads the health answer through toPageHealth",
    /healthRes\.ok \? toPageHealth\(await healthRes\.json\(\)\) : null/.test(source)
  );
  check("a quota account near its limit (status warning) is listed as such", /m\.status === "warning"/.test(source));
}

// ── Combos: per-step on/off ────────────────────────────────────────────────────────────────────
{
  const source = fs.readFileSync(`${D}/combos/page.tsx`, "utf8");
  const m = source.match(/const handleToggleStep = \(index\) => \{([\s\S]*?)\n  \};\n/);
  let models: any[] = [{ model: "a/x" }, { model: "b/y", weight: 2 }];
  const run = (index: number) =>
    vm.runInNewContext(`(${"(index) => {" + (m?.[1] ?? "") + "}"})(${index})`, {
      get models() {
        return models;
      },
      setModels: (next: any[]) => (models = next),
    });
  run(1);
  check("a step can be turned off and keeps its place", models[1]?.enabled === false && models[1].model === "b/y" && models.length === 2, JSON.stringify(models));
  run(1);
  check("and turned on again without a leftover flag", !("enabled" in models[1]) && models[1].weight === 2, JSON.stringify(models));
  check(
    "the builder shows the switch for each step",
    /checked=\{entry\.enabled !== false\}\s*onChange=\{\(\) => handleToggleStep\(index\)\}/.test(source)
  );
  check("the combo card shows a step turned off", /entry\?\.enabled === false/.test(source) && /"stepOff", "Turned off"/.test(source));
}

// ── Budget: a template applied to keys ─────────────────────────────────────────────────────────
{
  const source = fs.readFileSync(`${D}/usage/components/BudgetTab.tsx`, "utf8");
  const at = source.indexOf("const applyTemplateToSelected");
  const body = source.slice(at, source.indexOf("notify.success(", at));
  check(
    "the template reports a failure unless every key's save was taken",
    /const responses = await Promise\.all\(/.test(body) && /if \(!responses\.every\(\(res\) => res\.ok\)\) throw/.test(body)
  );
}

write(failed ? `\n${failed} FAILED` : "\nall passed");
process.exit(failed ? 1 : 0);
