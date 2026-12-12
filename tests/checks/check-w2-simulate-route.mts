// POST /api/playground/simulate-route is what the Combo Playground page calls: it sends the id
// of a saved combo and shows which targets would be tried, in order. Saved combos keep their
// steps in `models`; the answer must list them (with a configured provider shown as such) and
// must not be a 500 carrying an internal error text; a nested combo step lists that combo's
// targets. An inline combo keeps its old answer.
// In-process, no network.
// Run from the repository root:
//   DATA_DIR=$(mktemp -d) npx tsx --tsconfig tsconfig.json tests/checks/check-w2-simulate-route.mts
const write = (line: string) => process.stdout.write(line + "\n");
for (const k of ["log", "info", "warn", "debug", "error"] as const) console[k] = () => {};
let failed = 0;
const check = (name: string, ok: boolean, detail = "") => {
  if (!ok) failed++;
  write(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`);
};

const { POST } = await import("../../src/app/api/playground/simulate-route/route.ts");
const { createCombo } = await import("../../src/lib/db/combos.ts");
const { createProviderConnection } = await import("../../src/lib/db/providers.ts");

await createProviderConnection({
  provider: "openai",
  authType: "apikey",
  name: "shop-key",
  apiKey: "made-up-" + "simulate-key",
  isActive: true,
});

const combo = (await createCombo({
  name: "shop-chain",
  strategy: "priority",
  models: ["openai/gpt-made-up-mini", "anthropic/claude-made-up-sonnet"],
})) as { id: string; name: string };

const ask = async (body: unknown) => {
  const res = await POST(
    new Request("http://localhost/api/playground/simulate-route", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    })
  );
  const text = await res.text();
  let json: any = null;
  try {
    json = JSON.parse(text);
  } catch {
    /* checked below */
  }
  return { status: res.status, text, json };
};

let r = await ask({ comboId: combo.id, promptTokens: 1000 });
check(
  "a saved combo simulates with 200",
  r.status === 200,
  `status ${r.status} ${r.text.slice(0, 140)}`
);
check(
  "the answer does not carry an internal error text",
  !/Cannot read|undefined|TypeError/.test(r.text),
  r.text.slice(0, 140)
);
const targets: Array<Record<string, unknown>> = Array.isArray(r.json?.targets)
  ? r.json.targets
  : [];
check(
  "both steps are listed in order",
  targets.length === 2 &&
    targets[0].provider === "openai" &&
    String(targets[0].model).includes("gpt-made-up-mini") &&
    targets[1].provider === "anthropic" &&
    targets[0].rank === 1 &&
    targets[1].rank === 2,
  JSON.stringify(targets.map((t) => [t.provider, t.model, t.rank]))
);
check(
  "a provider with an active account is shown as available",
  targets[0]?.status === "available",
  String(targets[0]?.status)
);
check(
  "a provider without an account is shown as unknown",
  targets[1]?.status === "unknown",
  String(targets[1]?.status)
);
check("the combo name comes back", r.json?.comboName === "shop-chain", String(r.json?.comboName));

r = await ask({ comboId: "shop-chain" });
check("a saved combo can be named instead of its id", r.status === 200, `status ${r.status}`);

r = await ask({
  combo: {
    name: "inline",
    strategy: "priority",
    targets: [{ provider: "shop-key", model: "gpt-made-up-mini" }],
  },
});
check(
  "an inline combo that names an account still finds it",
  r.status === 200 && r.json?.targets?.[0]?.status === "available",
  `status ${r.status} ${JSON.stringify(r.json?.targets?.[0] ?? null)}`
);

// A saved combo with a nested combo step lists the nested combo's targets in place, as a
// request would reach them; a missing nested combo or a cycle adds none and says so.
await createCombo({
  name: "shop-outer",
  strategy: "priority",
  models: [
    { kind: "combo-ref", comboName: "shop-chain" },
    "openai/gpt-made-up-large",
    { kind: "combo-ref", comboName: "shop-gone" },
  ],
});
r = await ask({ comboId: "shop-outer" });
const nested: Array<Record<string, unknown>> = Array.isArray(r.json?.targets)
  ? r.json.targets
  : [];
check(
  "a nested combo expands to its targets in order",
  r.status === 200 &&
    nested.length === 3 &&
    String(nested[0].model).includes("gpt-made-up-mini") &&
    nested[1].provider === "anthropic" &&
    String(nested[2].model).includes("gpt-made-up-large"),
  `status ${r.status} ${JSON.stringify(nested.map((t) => [t.provider, t.model]))}`
);
check(
  "a missing nested combo is named in a warning",
  Array.isArray(r.json?.warnings) &&
    r.json.warnings.some((w: string) => w.includes("shop-gone")) &&
    !r.json.warnings.some((w: string) => w.includes('"shop-chain"')),
  JSON.stringify(r.json?.warnings)
);

await createCombo({
  name: "shop-loop-a",
  strategy: "priority",
  models: [{ kind: "combo-ref", comboName: "shop-loop-b" }],
});
await createCombo({
  name: "shop-loop-b",
  strategy: "priority",
  models: ["openai/gpt-made-up-mini", { kind: "combo-ref", comboName: "shop-loop-a" }],
});
r = await ask({ comboId: "shop-loop-a" });
check(
  "a cycle of nested combos answers once, without repeating targets",
  r.status === 200 && r.json?.targets?.length === 1,
  `status ${r.status} ${JSON.stringify(r.json?.targets?.map((t: any) => t.model))}`
);

r = await ask({ comboId: "no-such-combo" });
check("an unknown combo answers 404", r.status === 404, `status ${r.status}`);

// A body that is not JSON is the caller's mistake: 400, without the parser's own text.
const bad = await POST(
  new Request("http://localhost/api/playground/simulate-route", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: '{"comboId": "shop-chain",',
  })
);
const badText = await bad.text();
check("a body that is not JSON answers 400", bad.status === 400, `status ${bad.status}`);
check(
  "that answer does not carry the parser's message",
  !/Unexpected|JSON at position|Expected .* after|SyntaxError/i.test(badText),
  badText.slice(0, 140)
);

write(failed ? `${failed} failed` : "all passed");
process.exit(failed ? 1 : 0);
