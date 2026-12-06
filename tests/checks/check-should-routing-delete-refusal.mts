// Settings > Routing, model routing rules (src/shared/components/ModelRoutingSection.tsx): when the
// server refused a delete, the row stayed and nothing was shown. The refusal now shows an error
// notice with the server's reason, as the other failed writes on the page (RoutingTab) do. An
// answer whose error has no readable words gives a plain sentence, never "[object Object]".
// Run from the repository root:
//   sh tests/checks/run.sh check-should-routing-delete-refusal.mts
import fs from "node:fs";
import path from "node:path";

for (const k of ["log", "info", "warn", "debug", "error"] as const) console[k] = () => {};
let failed = 0;
const check = (name: string, ok: boolean, detail = "") => {
  if (!ok) failed++;
  process.stdout.write(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}\n`);
};
const root = path.join(import.meta.dirname, "../..");
const mod: any = await import("../../src/shared/components/ModelRoutingSection.tsx");
const reason = mod.refusalReason as ((body: unknown) => string | null) | undefined;
check("the component gives the reason of a refused write", typeof reason === "function");
if (typeof reason === "function") {
  const cases: Array<[string, unknown, string | null]> = [
    ["an error with a message gives the message", { error: { message: "Rule is in use" } }, "Rule is in use"],
    ["an error given as a sentence gives the sentence", { error: "Rule is in use" }, "Rule is in use"],
    ["an error object without a message gives no reason", { error: { code: "locked" } }, null],
    ["an empty message gives no reason", { error: { message: "  " } }, null],
    ["a body that is not JSON gives no reason", null, null],
  ];
  for (const [name, body, want] of cases) {
    const got = reason(body);
    check(name, got === want, JSON.stringify(got));
    check(`${name}: never "[object Object]"`, !String(got).includes("[object Object]"));
  }
}
const src = fs.readFileSync(path.join(root, "src/shared/components/ModelRoutingSection.tsx"), "utf8");
const del = src.slice(src.indexOf("const handleDelete = async"), src.indexOf("const handleToggle = async"));
check(
  "the delete handler shows the reason, or the plain sentence",
  del.includes('refusalReason(body) ?? t("deleteRoutingRuleNoReason")') && del.includes("notify.error(")
);
const en = JSON.parse(fs.readFileSync(path.join(root, "src/i18n/messages/en.json"), "utf8"));
check(
  "the English title and the plain sentence exist",
  typeof en.settings?.deleteRoutingRuleFailed === "string" &&
    typeof en.settings?.deleteRoutingRuleNoReason === "string"
);
process.exit(failed ? 1 : 0);
