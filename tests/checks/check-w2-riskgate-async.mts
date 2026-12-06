// Prompt compression: the risk gate keeps its spans verbatim on the async entry point too
// (the chat pipeline calls applyCompressionAsync; the ultra mode skipped the gate there).
// Run from the repository root:
//   DATA_DIR=$(mktemp -d) npx tsx --tsconfig tsconfig.json tests/checks/check-w2-riskgate-async.mts
const { applyCompression, applyCompressionAsync } =
  await import("../../open-sse/services/compression/strategySelector.ts");

let failed = 0;
const check = (name: string, ok: boolean, detail = "") => {
  if (!ok) failed++;
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`);
};

const pemKey = [
  "-----BEGIN " + "PRIVATE KEY-----",
  "the very basic example body of a made up key that is really just some words",
  "-----END " + "PRIVATE KEY-----",
].join("\n");
const secret = "password = " + "example" + "Value1234";
const filler =
  "Please basically just really look at the following thing very carefully and actually " +
  "tell me what is wrong with it, because I think that it is quite possibly broken somehow. ";
const text = `${filler.repeat(6)}\n${pemKey}\n${filler.repeat(3)}\nThe ${secret} was set.\n${filler.repeat(3)}`;
const body = () => ({
  model: "example-model",
  messages: [
    { role: "system", content: "You help." },
    { role: "user", content: text },
  ],
});
const config = (riskGate: boolean) =>
  ({
    enabled: true,
    preserveSystemPrompt: true,
    ...(riskGate ? { riskGate: { enabled: true } } : {}),
  }) as never;
const userText = (r: { body: Record<string, unknown> }) =>
  String((r.body.messages as Array<{ content: unknown }>)[1].content);

{
  const r = applyCompression(body(), "ultra", { config: config(true) });
  const out = userText(r);
  check(
    "sync ultra with the gate on: the key and the secret are kept verbatim",
    out.includes(pemKey) && out.includes(secret)
  );
}

{
  const r = await applyCompressionAsync(body(), "ultra", { config: config(true) });
  const out = userText(r);
  check(
    "async ultra with the gate on: the key is kept verbatim",
    out.includes(pemKey),
    out.includes(pemKey) ? "" : JSON.stringify(out.slice(0, 400))
  );
  check("async ultra with the gate on: the secret is kept verbatim", out.includes(secret));
  const stats = r.stats as { riskGate?: { spansProtected?: number } } | null;
  check(
    "async ultra with the gate on: the stats count the protected spans",
    (stats?.riskGate?.spansProtected ?? 0) >= 2,
    JSON.stringify(stats?.riskGate ?? null)
  );
}

{
  const r = await applyCompressionAsync(body(), "lite", { config: config(true) });
  const out = userText(r);
  check("async lite with the gate on: the key is kept verbatim", out.includes(pemKey));
}

{
  const syncOff = applyCompression(body(), "ultra", { config: config(false) });
  const asyncOff = await applyCompressionAsync(body(), "ultra", { config: config(false) });
  check(
    "gate off: async ultra gives the same body as sync ultra",
    JSON.stringify(syncOff.body) === JSON.stringify(asyncOff.body)
  );
  check("gate off: no gate stats", !(asyncOff.stats as { riskGate?: unknown })?.riskGate);
  check("gate off: ultra still compresses the filler", asyncOff.compressed === true);
}

{
  const r = await applyCompressionAsync(body(), "off", { config: config(true) });
  check("mode off with the gate on: body unchanged", JSON.stringify(r.body) === JSON.stringify(body()));
}

process.exit(failed ? 1 : 0);
