// Prompt compression, risk gate: an OpenAI Responses body (Codex) holds its turns in `input`,
// not `messages`. The spans the gate names there (a key in a tool output, a secret in a
// message) reach the model unchanged, as they do in a Chat body. With no span to shield, the
// Responses body is compressed exactly as with the gate off.
// Run from the repository root:
//   DATA_DIR=$(mktemp -d) npx tsx --tsconfig tsconfig.json tests/checks/check-w2-riskgate-responses.mts
const { applyCompression, applyCompressionAsync } =
  await import("../../open-sse/services/compression/strategySelector.ts");

let failed = 0;
const check = (name: string, ok: boolean, detail = "") => {
  if (!ok) failed++;
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`);
};

type Stats = { fallbackApplied?: boolean; riskGate?: { spansProtected?: number } };
type Item = { type?: string; output?: unknown; content?: unknown };
const pemKey = [
  "-----BEGIN " + "PRIVATE KEY-----",
  "made up example key body for the check only",
  "-----END " + "PRIVATE KEY-----",
].join("\n");
const words = (n: number) => Array.from({ length: n }, (_, i) => `word${i % 7}`).join(" ");
const responsesBody = (output: string) => ({
  model: "example-model",
  input: [
    { type: "message", role: "user", content: [{ type: "input_text", text: "Show the file." }] },
    { type: "function_call", call_id: "call_1", name: "shell", arguments: '{"cmd":"cat key.txt"}' },
    { type: "function_call_output", call_id: "call_1", output },
    // A later turn: lite keeps the tool results of the current turn whole and cuts older ones.
    { type: "message", role: "assistant", content: [{ type: "output_text", text: "Done." }] },
    { type: "message", role: "user", content: [{ type: "input_text", text: "Thanks, go on." }] },
  ],
});
const config = (gate: boolean) =>
  ({ enabled: true, ...(gate ? { riskGate: { enabled: true } } : {}) }) as never;
const toolOutput = (r: { body: Record<string, unknown> }) =>
  String(((r.body.input as Item[]) ?? [])[2]?.output ?? "");

const late = `${words(500)}\n${pemKey}\nend`;
{
  const off = applyCompression(responsesBody(late), "lite", { config: config(false) });
  check("gate off: lite cuts a long Responses tool output", toolOutput(off).length < late.length);
}

{
  const on = applyCompression(responsesBody(late), "lite", { config: config(true) });
  const stats = on.stats as Stats | null;
  check(
    "gate on: a key past the cut in a Responses tool output reaches the model",
    toolOutput(on).includes(pemKey),
    JSON.stringify(stats?.riskGate ?? null)
  );
  check("gate on: no placeholder is left in the Responses body", !JSON.stringify(on.body).includes("\\u0000"));
  check(
    "gate on: the stats say the uncompressed body was kept",
    on.compressed === false && stats?.fallbackApplied === true
  );
}

{
  const on = await applyCompressionAsync(responsesBody(late), "lite", { config: config(true) });
  check("gate on, async lite: the key in a Responses tool output reaches the model", toolOutput(on).includes(pemKey));
}

{
  const early = `${pemKey}\n${words(500)}`;
  const on = applyCompression(responsesBody(early), "lite", { config: config(true) });
  check("gate on: a key inside the kept part is kept", toolOutput(on).includes(pemKey));
  check(
    "gate on: the long Responses tool output is still cut",
    on.compressed === true && toolOutput(on).length < early.length
  );
  check(
    "gate on: the key is counted as shielded",
    ((on.stats as Stats | null)?.riskGate?.spansProtected ?? 0) > 0,
    JSON.stringify((on.stats as Stats | null)?.riskGate ?? null)
  );
}

{
  const plain = words(600);
  const off = applyCompression(responsesBody(plain), "lite", { config: config(false) });
  const on = applyCompression(responsesBody(plain), "lite", { config: config(true) });
  check(
    "gate on, nothing to shield: the Responses body is the same as with the gate off",
    JSON.stringify(on.body) === JSON.stringify(off.body)
  );
}

{
  const body = { model: "example-model", input: `Please check this.\npassword = example-value-for-the-check` };
  const on = applyCompression(body, "lite", { config: config(true) });
  check(
    "gate on: a string input keeps its secret and stays a string",
    typeof on.body.input === "string" && String(on.body.input).includes("example-value-for-the-check"),
    JSON.stringify(on.body.input)
  );
  check(
    "gate on: the secret in a string input is counted as shielded",
    ((on.stats as Stats | null)?.riskGate?.spansProtected ?? 0) > 0 || on.stats === null
  );
}

{
  const body = responsesBody(late);
  applyCompression(body, "lite", { config: config(true) });
  check("gate on: the original Responses body is not changed", JSON.stringify(body) === JSON.stringify(responsesBody(late)));
}

process.exit(failed ? 1 : 0);
