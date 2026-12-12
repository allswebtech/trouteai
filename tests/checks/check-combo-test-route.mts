// The combo test (POST /api/combos/test), through the real route and the real chat pipeline with
// fetch answering in place of the provider:
// - each step runs in-process: no client API key exists and REQUIRE_API_KEY is on, still a step
//   that answers is "ok" with its text (calling our own /v1 over HTTP failed every step with 401);
// - the probe is streamed, steps run one after another, and the answer names the first step that
//   worked, with testMode "target-health-check";
// - a provider error is that step's error with its status, a 200 without text is an error, and
//   neither stops the next step;
// - the client leaving ends the running step as "Client disconnected" and starts no other;
// - an unknown name is a 404, a combo without models a 400, a body that is not JSON a 400.
// Fake data only; no network. Run from the repository root:
//   sh tests/checks/run.sh check-combo-test-route.mts
for (const level of ["log", "info", "debug", "warn", "error"] as const) console[level] = () => {};
process.env.API_KEY_SECRET ||= "fake-check-secret-0000000000000000";
const { POST: testPost } = await import("../../src/app/api/combos/test/route.ts");
const { createCombo } = await import("../../src/lib/db/combos.ts");
const { createProviderConnection } = await import("../../src/lib/db/providers.ts");
const { updateSettings } = await import("../../src/lib/db/settings.ts");

let failed = 0;
const check = (name: string, ok: boolean, detail = "") => {
  if (!ok) failed++;
  process.stdout.write(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}\n`);
};

await updateSettings({ requireLogin: false });
await createProviderConnection({
  provider: "openai",
  authType: "apikey",
  name: "fake-openai",
  apiKey: "fake-openai-key-0000",
  isActive: true,
});

const sse = (model: string, text: string) =>
  [
    { choices: [{ index: 0, delta: { role: "assistant", content: text }, finish_reason: null }] },
    {
      choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
      usage: { prompt_tokens: 5, completion_tokens: 1, total_tokens: 6 },
    },
  ]
    .map(
      (chunk) =>
        `data: ${JSON.stringify({ id: "chatcmpl-fake", object: "chat.completion.chunk", created: 1, model, ...chunk })}\n\n`
    )
    .join("") + "data: [DONE]\n\n";

type Call = { model: string; stream: unknown; start: number; end: number };
const calls: Call[] = [];
const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
globalThis.fetch = (async (input: unknown, init: { body?: string; signal?: AbortSignal } = {}) => {
  const url = String(input instanceof Request ? input.url : input);
  if (!url.startsWith("https://api.openai.com/")) {
    return new Response("{}", { status: 404, headers: { "content-type": "application/json" } });
  }
  const body = JSON.parse(String(init.body || "{}"));
  const call: Call = { model: String(body.model), stream: body.stream, start: Date.now(), end: 0 };
  calls.push(call);
  try {
    if (call.model === "fake-hang") {
      await new Promise<never>((_, reject) => {
        const fail = () => reject(Object.assign(new Error("aborted"), { name: "AbortError" }));
        if (init.signal?.aborted) fail();
        init.signal?.addEventListener("abort", fail, { once: true });
      });
    }
    await wait(120);
    if (call.model === "fake-broken") {
      return new Response(JSON.stringify({ error: { message: "the fake provider broke" } }), {
        status: 500,
        headers: { "content-type": "application/json" },
      });
    }
    const text = call.model === "fake-silent" ? "" : "4";
    return new Response(sse(call.model, text), {
      status: 200,
      headers: { "content-type": "text/event-stream" },
    });
  } finally {
    call.end = Date.now();
  }
}) as never;

const step = (model: string) => ({ kind: "model", model: `openai/${model}`, providerId: "openai" });
async function runTest(body: unknown, signal?: AbortSignal) {
  const res = await testPost(
    new Request("http://localhost/api/combos/test", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: typeof body === "string" ? body : JSON.stringify(body),
      signal,
    })
  );
  return { status: res.status, json: (await res.json().catch(() => ({}))) as any };
}

// Three steps: broken, silent, then one that answers.
await createCombo({
  name: "probe-mixed",
  strategy: "priority",
  models: [step("fake-broken"), step("fake-silent"), step("fake-ok")],
});
{
  calls.length = 0;
  const { status, json } = await runTest({ comboName: "probe-mixed" });
  const results: any[] = json.results ?? [];
  const byModel = (m: string) => results.find((r) => r.model === `openai/${m}`);
  check("the test answers 200", status === 200, `status ${status}`);
  check("every step has a result", results.length === 3, `${results.length}`);
  check(
    "the step that answers is ok with its text (no API key exists, in-process)",
    byModel("fake-ok")?.status === "ok" && byModel("fake-ok")?.responseText === "4",
    JSON.stringify(byModel("fake-ok"))
  );
  check(
    "resolvedBy names the first step that worked",
    json.resolvedBy === "openai/fake-ok" && json.resolvedByTarget?.model === "openai/fake-ok",
    String(json.resolvedBy)
  );
  check("testMode is target-health-check", json.testMode === "target-health-check", json.testMode);
  const broken = byModel("fake-broken");
  check(
    "a provider error is that step's error, with an error status",
    broken?.status === "error" && Number(broken?.statusCode) >= 400 && !!broken?.error,
    JSON.stringify(broken)
  );
  check("a provider error is not a timeout", broken?.isTimeout !== true, JSON.stringify(broken));
  const silent = byModel("fake-silent");
  check("a 200 without text is an error", silent?.status === "error", JSON.stringify(silent));
  const probes = calls.filter((c) => c.model.startsWith("fake-"));
  check(
    "each step reached the provider, streamed",
    ["fake-broken", "fake-silent", "fake-ok"].every((m) => probes.some((c) => c.model === m)) &&
      probes.every((c) => c.stream === true),
    probes.map((c) => `${c.model}:${String(c.stream)}`).join(",")
  );
  const firstOk = probes.find((c) => c.model === "fake-ok");
  const firstSilent = probes.find((c) => c.model === "fake-silent");
  check(
    "steps run one after another",
    !!firstOk && !!firstSilent && firstOk.start >= firstSilent.end,
    `silent ended ${firstSilent?.end}, ok started ${firstOk?.start}`
  );
}

// The client leaves while the first step is running.
await createCombo({
  name: "probe-leave",
  strategy: "priority",
  models: [step("fake-hang"), step("fake-ok")],
});
{
  calls.length = 0;
  const controller = new AbortController();
  setTimeout(() => controller.abort(), 300);
  const started = Date.now();
  const { status, json } = await runTest({ comboName: "probe-leave" }, controller.signal);
  const results: any[] = json.results ?? [];
  check("leaving: the test still answers", status === 200, `status ${status}`);
  check(
    "leaving: the running step reads Client disconnected",
    results[0]?.status === "error" && results[0]?.error === "Client disconnected",
    JSON.stringify(results[0])
  );
  check(
    "leaving: no other step starts",
    results.length === 1 && !calls.some((c) => c.model === "fake-ok"),
    `${results.length} results, ${calls.map((c) => c.model).join(",")}`
  );
  check("leaving: it ends at once, not at the deadline", Date.now() - started < 10_000);
}

// Refusals.
{
  const unknown = await runTest({ comboName: "no-such-combo" });
  check("an unknown name is a 404", unknown.status === 404, `status ${unknown.status}`);
  await createCombo({ name: "probe-empty", strategy: "priority", models: [] });
  const empty = await runTest({ comboName: "probe-empty" });
  check("a combo without models is a 400", empty.status === 400, `status ${empty.status}`);
  const bad = await runTest("{not json");
  check("a body that is not JSON is a 400", bad.status === 400, `status ${bad.status}`);
  const missing = await runTest({});
  check("a body without comboName is a 400", missing.status === 400, `status ${missing.status}`);
}

process.stdout.write(failed === 0 ? "all passed\n" : `${failed} failed\n`);
process.exit(failed ? 1 : 0);
