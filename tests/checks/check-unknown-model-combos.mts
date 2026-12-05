// The 404 for a name no combo and no account serves lists only the combos the caller may use:
// for a key limited to some combos, those; for any caller, never a combo that is hidden from the
// model list or switched off. Before, it listed every combo of the gateway to every key. Through
// the real chat route, both places that answer it (a bare name, a provider/model name).
// In-process, a throwaway data folder; no network. Run from the repository root:
//   sh tests/checks/run.sh check-unknown-model-combos.mts
for (const level of ["log", "info", "debug", "warn", "error"] as const) console[level] = () => {};
process.env.API_KEY_SECRET ||= "fake-check-secret-0000000000000000";
const { POST: chatPost } = await import("../../src/app/api/v1/chat/completions/route.ts");
const { createCombo } = await import("../../src/lib/db/combos.ts");
const { createApiKey, updateApiKeyPermissions } = await import("../../src/lib/db/apiKeys.ts");

let failed = 0;
const check = (name: string, ok: boolean, detail = "") => {
  if (!ok) failed++;
  process.stdout.write(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}\n`);
};

const step = { kind: "model", model: "openai/fake-model-a", providerId: "openai" };
await createCombo({ name: "team-open", models: [step] });
await createCombo({ name: "team-allowed", models: [step] });
await createCombo({ name: "team-secret", models: [step] });
await createCombo({ name: "team-hidden", models: [step], isHidden: true });
await createCombo({ name: "team-off", models: [step], isActive: false });

const limited = (await createApiKey("only-allowed", "fake-machine-0001")) as {
  id: string;
  key: string;
};
await updateApiKeyPermissions(limited.id, { allowedCombos: ["team-allowed", "combo/team-open"] });
const open = (await createApiKey("any-combo", "fake-machine-0002")) as { key: string };

async function ask(key: string, model: string) {
  const res = await chatPost(
    new Request("http://localhost/v1/chat/completions", {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${key}` },
      body: JSON.stringify({ model, stream: false, messages: [{ role: "user", content: "hi" }] }),
    })
  );
  const json = await res.json().catch(() => ({}));
  return { status: res.status, message: String(json?.error?.message ?? "") };
}
const named = (message: string) =>
  ["team-open", "team-allowed", "team-secret", "team-hidden", "team-off"].filter((n) =>
    message.includes(n)
  );

for (const model of ["claude-opus-4-8", "openai/made-up-model-x"]) {
  const a = await ask(limited.key, model);
  check(
    `${model}, a key limited to two combos: 404 that still says model not found`,
    a.status === 404 && /^Model not found: no combo or account serves/.test(a.message),
    `${a.status} ${a.message}`
  );
  check(
    `${model}, a key limited to two combos: only those two are named`,
    named(a.message).join(",") === "team-open,team-allowed",
    named(a.message).join(",") || a.message
  );
  const b = await ask(open.key, model);
  check(
    `${model}, a key with no combo limit: every combo it may use, none hidden or switched off`,
    b.status === 404 && named(b.message).join(",") === "team-open,team-allowed,team-secret",
    named(b.message).join(",") || `${b.status} ${b.message}`
  );
}
process.exit(failed ? 1 : 0);
