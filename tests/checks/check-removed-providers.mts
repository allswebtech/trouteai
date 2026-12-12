// Accounts saved by an older release for a provider that has since left the catalog (Windsurf,
// Puter, OpenCode Free, ...; src/shared/constants/removedProviders.ts). Their rows stay in the database, so going back to the older release
// keeps them. Before, a request naming such a provider by its id went out with the account's key
// to the default OpenAI address (the fallback executor of an unknown id), and one naming the old
// short alias said "no account serves" although the account was there. Now:
//  - a request by id or old alias answers 410 "Provider is retired and unavailable." and reaches
//    no address (streamed or not);
//  - the Providers page lists the leftover accounts with what to do (re-add under a successor, or
//    remove them), and a successor named there is a provider of this release;
//  - no retired name is the id, alias or model prefix of a live provider, so retiring it blocks
//    nothing.
// Fake data and a fake fetch only; no network. Run from the repository root:
//   sh tests/checks/run.sh check-removed-providers.mts
process.env.API_KEY_SECRET ||= "fake-check-secret-0000000000000000";
const write = (line: string) => process.stdout.write(line + "\n");
for (const k of ["log", "info", "warn", "debug", "error"] as const) console[k] = () => {};

let failed = 0;
const check = (name: string, ok: boolean, detail = "") => {
  if (!ok) failed++;
  write(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`);
};

const { REMOVED_PROVIDERS } = await import("../../src/shared/constants/removedProviders.ts");
const { ALIAS_TO_PROVIDER_ID } = await import("../../open-sse/services/providerAlias.ts");
const { REGISTRY } = await import("../../open-sse/config/providerRegistry.ts");
const { AI_PROVIDERS } = await import("../../src/shared/constants/providers.ts");
const { createProviderConnection } = await import("../../src/lib/db/providers.ts");
const { createApiKey } = await import("../../src/lib/db/apiKeys.ts");
const { listDeprecatedProviderLeftovers } =
  await import("../../src/lib/providers/deprecatedProviderCleanup.ts");
const { POST: chatPost } = await import("../../src/app/api/v1/chat/completions/route.ts");
const KEY = ((await createApiKey("check client", "check-machine")) as { key: string }).key;

const outbound: string[] = [];
globalThis.fetch = (async (input: unknown) => {
  outbound.push(new URL(String(input instanceof Request ? input.url : input)).host);
  return new Response(JSON.stringify({ error: { message: "check stand-in" } }), {
    status: 503,
    headers: { "content-type": "application/json" },
  });
}) as never;

// ── No removed id or alias belongs to a live provider ────────────────────────────────────────
const live = new Map<string, string>();
for (const entry of Object.values(REGISTRY) as Array<{ id: string; alias?: string }>) {
  live.set(entry.id, `the id of ${entry.id}`);
  if (entry.alias) live.set(entry.alias, `the alias of ${entry.id}`);
}
for (const [id, provider] of Object.entries(AI_PROVIDERS as Record<string, { alias?: string }>)) {
  if (!live.has(id)) live.set(id, `the dashboard id ${id}`);
  if (provider?.alias && !live.has(provider.alias)) live.set(provider.alias, `the dashboard alias of ${id}`);
}
for (const [alias, id] of Object.entries(ALIAS_TO_PROVIDER_ID)) {
  if (!live.has(alias)) live.set(alias, `a model prefix of ${id}`);
}
for (const [id, provider] of Object.entries(REMOVED_PROVIDERS)) {
  for (const name of provider.retire) {
    check(`${name} is no live provider's id or alias`, !live.has(name), live.get(name) ?? "");
  }
  if (provider.migrateTo) {
    check(
      `${id}: the successor ${provider.migrateTo} is a provider of this release`,
      Boolean((REGISTRY as Record<string, unknown>)[provider.migrateTo])
    );
  }
}

// ── A saved account of each removed provider fails closed ────────────────────────────────────
const saved: Array<{ id: string; provider: string; name: string }> = [];
for (const id of Object.keys(REMOVED_PROVIDERS)) {
  const row = (await createProviderConnection({
    provider: id,
    authType: "apikey",
    name: `saved ${id}`,
    apiKey: "sk-saved-fake-000000000000",
    isActive: true,
  })) as { id: string };
  saved.push({ id: row.id, provider: id, name: `saved ${id}` });
}

async function ask(model: string, stream = false) {
  const request = new Request("http://localhost/v1/chat/completions", {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${KEY}` },
    body: JSON.stringify({ model, stream, messages: [{ role: "user", content: "hi" }] }),
  });
  const res = await (chatPost as (r: Request) => Promise<Response>)(request);
  return { status: res.status, text: await res.text() };
}

for (const provider of Object.values(REMOVED_PROVIDERS)) {
  for (const name of provider.retire) {
    for (const stream of [false, true]) {
      outbound.length = 0;
      const res = await ask(`${name}/some-model`, stream);
      check(
        `${name}/some-model${stream ? " (streamed)" : ""}: 410 retired, no request out`,
        res.status === 410 && res.text.includes("PROVIDER_RETIRED") && outbound.length === 0,
        `status ${res.status}, out ${outbound.join(",") || "none"}`
      );
    }
  }
}
// A live provider next to them is not touched by the list, nor the "opencode" model prefix, which
// now leads to OpenCode Zen (and never to the old "opencode" rows).
for (const model of ["openai/gpt-4o-mini", "opencode/big-pickle"]) {
  outbound.length = 0;
  const answer = await ask(model);
  check(
    `${model} is not refused as retired, and no old row answers it`,
    answer.status !== 410 && outbound.length === 0,
    `status ${answer.status}, out ${outbound.join(",") || "none"}`
  );
}

// ── The Providers page lists the leftovers with what to do ────────────────────────────────────
const leftovers = listDeprecatedProviderLeftovers(saved);
for (const [id, provider] of Object.entries(REMOVED_PROVIDERS)) {
  const group = leftovers.find((g) => g.provider === id);
  check(
    `${id}: listed as a leftover with its notice`,
    Boolean(group) &&
      group!.connectionIds.length === 1 &&
      group!.migrateTo === provider.migrateTo &&
      group!.reason === provider.reason,
    JSON.stringify(group ?? null)
  );
}
check(
  "a live provider's account is no leftover",
  listDeprecatedProviderLeftovers([{ id: "x", provider: "openai", name: "live" }]).length === 0
);

write(failed ? `${failed} failed` : "all passed");
process.exit(failed ? 1 : 0);
