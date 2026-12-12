// A request goes only to a provider the owner set up. With one stand-in account for one model,
// a bare name nothing of the owner's serves (claude-opus-4-1) makes no outgoing request and
// answers 404 not_found_error naming the model. A keyless provider (AI Horde, which
// takes any model name) gets no request until the owner switches it on; then it is used. The
// dashboard's blocked list shows a keyless provider that is not switched on as blocked, and
// taking it out switches it on. Requests carry a client key: REQUIRE_API_KEY is on by default.
// In-process, fetch is replaced: no server, no network. Run from the repository root:
//   DATA_DIR=$(mktemp -d) npx tsx --tsconfig tsconfig.json tests/checks/check-own-providers-only.mts
import { POST as messagesPost } from "../../src/app/api/v1/messages/route.ts";
import { createProviderConnection } from "../../src/lib/db/providers.ts";
import { createApiKey } from "../../src/lib/db/apiKeys.ts";
process.env.JWT_SECRET ||= "fake-check-jwt-secret-000000000000000000000000";
process.env.API_KEY_SECRET ||= "fake-check-secret-0000000000000000";
const { PATCH: settingsPatch, GET: settingsGet } = await import("../../src/app/api/settings/route.ts");
const { signDashboardSession } = await import("../../src/server/auth/dashboardSession.ts");
const { getSettings } = await import("../../src/lib/db/settings.ts");

const write = (line: string) => process.stdout.write(line + "\n");
for (const k of ["log", "info", "warn", "debug", "error"] as const) console[k] = () => {};
let failed = 0;
const check = (name: string, ok: boolean, detail = "") => {
  if (!ok) failed++;
  write(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`);
};

let outgoing: string[] = [];
globalThis.fetch = (async (input: unknown, init: { body?: string } = {}) => {
  const url = String(input instanceof Request ? input.url : input);
  outgoing.push(url);
  const body = JSON.parse(String(init.body || "{}"));
  return new Response(
    JSON.stringify({ id: "x", object: "chat.completion", model: body.model, choices: [{ index: 0, message: { role: "assistant", content: "OK" }, finish_reason: "stop" }], usage: { prompt_tokens: 3, completion_tokens: 1, total_tokens: 4 } }),
    { headers: { "content-type": "application/json" } }
  );
}) as never;

await createProviderConnection({ provider: "openai", authType: "apikey", name: "one", apiKey: "sk-fake-own-0000", isActive: true });
const clientKey = ((await createApiKey("own-providers", "fake-machine-0301")) as { key: string }).key;
const KEYLESS = "aihorde";
const KEYLESS_MODEL = `${KEYLESS}/koboldcpp/Llama-3.2-3B-Instruct-Q4_K_M`;

async function send(model: string) {
  outgoing = [];
  const res = await messagesPost(
    new Request("http://localhost/v1/messages", {
      method: "POST",
      headers: { "content-type": "application/json", "anthropic-version": "2023-06-01", authorization: `Bearer ${clientKey}` },
      body: JSON.stringify({ model, max_tokens: 8, messages: [{ role: "user", content: "Hi" }] }),
    }),
    {}
  );
  const text = await res.text();
  let json: any = null;
  try {
    json = JSON.parse(text);
  } catch {}
  return { status: res.status, type: json?.error?.type, message: String(json?.error?.message ?? text), outgoing: [...outgoing] };
}

const bare = await send("claude-opus-4-1");
check(
  "a bare name nothing of the owner's serves makes no outgoing request",
  bare.outgoing.length === 0,
  bare.outgoing.join(", ")
);
// No provider lists the name any more, so it is an unknown model: the Messages API's 404
// not_found_error, naming the model (src/shared/utils/anthropicErrorShape.ts).
check(
  "it answers 404 not_found_error naming the model",
  bare.status === 404 && bare.type === "not_found_error" && /model/i.test(bare.message) && bare.message.includes("claude-opus-4-1"),
  `${bare.status} ${bare.type} ${bare.message.slice(0, 160)}`
);

// ---- the dashboard's switch, through the settings route ------------------------------------------
const cookie = `auth_token=${await signDashboardSession()}`;
async function settings(method: "GET" | "PATCH", body?: unknown) {
  const handler = method === "GET" ? settingsGet : settingsPatch;
  const res = await handler(
    new Request("http://localhost/api/settings", {
      method,
      headers: { "content-type": "application/json", origin: "http://localhost", cookie },
      body: body === undefined ? undefined : JSON.stringify(body),
    })
  );
  return { status: res.status, body: (await res.json().catch(() => null)) as any };
}
const enabledNow = async () => JSON.stringify(((await getSettings()) as any).enabledNoAuthProviders ?? []);

const shown = await settings("GET");
check(
  "the dashboard shows a keyless provider that is not switched on as blocked",
  Array.isArray(shown.body?.blockedProviders) && shown.body.blockedProviders.includes(KEYLESS),
  JSON.stringify(shown.body?.blockedProviders)
);

// the combo builder offers a keyless provider only once it is switched on
const { getComboBuilderOptions } = await import("../../src/lib/combos/builderOptions.ts");
const offered = async () =>
  ((await getComboBuilderOptions()) as any).providers.some((p: any) => p.providerId === KEYLESS);
check("the combo builder does not offer a keyless provider that is off", !(await offered()));

// an old tab, or another program, saves its own list that never held the keyless providers
const oldSave = await settings("PATCH", { blockedProviders: [] });
const afterOld = await send(KEYLESS_MODEL);
check(
  "an old-style save of blockedProviders without the keyless ids switches none on, and no request leaves",
  oldSave.status === 200 && (await enabledNow()) === "[]" && afterOld.outgoing.length === 0 && afterOld.status >= 400,
  `${oldSave.status} enabled=${await enabledNow()} ${afterOld.status} out=${afterOld.outgoing.join(",")}`
);

// the Enable button: the shown list without it, and its name
const shownNow = (await settings("GET")).body.blockedProviders as string[];
const enable = await settings("PATCH", {
  blockedProviders: shownNow.filter((p) => p !== KEYLESS),
  enableNoAuthProvider: KEYLESS,
});
check("Enable switches on exactly that one", enable.status === 200 && (await enabledNow()) === JSON.stringify([KEYLESS]), `${enable.status} ${await enabledNow()}`);
check("once switched on, the combo builder offers it", await offered());
const on = await send(KEYLESS_MODEL);
check("once switched on, the request goes to it", on.outgoing.length > 0, `${on.status} ${on.outgoing.join(", ")}`);

// Disable: the shown list with it again
const shownOn = (await settings("GET")).body.blockedProviders as string[];
const disable = await settings("PATCH", { blockedProviders: [...shownOn, KEYLESS] });
const off = await send(KEYLESS_MODEL);
check(
  "Disable switches it off again: no request leaves",
  disable.status === 200 && (await enabledNow()) === "[]" && off.outgoing.length === 0,
  `${disable.status} ${await enabledNow()} out=${off.outgoing.join(",")}`
);
const reEnable = await settings("PATCH", { enableNoAuthProvider: KEYLESS });
check(
  "Enable alone after a Disable switches it on again",
  reEnable.status === 200 && (await enabledNow()) === JSON.stringify([KEYLESS]) && (await send(KEYLESS_MODEL)).outgoing.length > 0,
  `${reEnable.status} ${await enabledNow()}`
);

write(failed ? `\n${failed} FAILED` : "\nall passed");
process.exit(failed ? 1 : 0);
