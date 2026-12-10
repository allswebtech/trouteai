// GLM: the client's own thinking type wins over the connection default, the Anthropic transport
// always sends a valid thinking budget (Z.ai refuses "enabled" without one), and GLM's own
// start timer gives a high-effort reasoning request the same raised floor as other providers.
// Offline (fetch is replaced). Run from the repository root:
//   DATA_DIR=$(mktemp -d) npx tsx --tsconfig tsconfig.json tests/checks/check-handoff-executors-services-glm.mts
const write = (line: string) => process.stdout.write(`${line}\n`);
for (const level of ["log", "info", "debug", "warn"] as const) console[level] = () => {};

const { GlmExecutor } = await import("../../open-sse/executors/glm.ts");
const { initTranslators } = await import("../../open-sse/translator/index.ts");
await (initTranslators as (() => unknown) | undefined)?.();

let failed = 0;
const check = (name: string, ok: boolean, detail = "") => {
  if (!ok) failed++;
  write(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`);
};

type Json = Record<string, any>;
const creds = { apiKey: "fake-glm-key-0000", providerSpecificData: {} };
const msgs = [{ role: "user", content: "hi" }];
const transform = (
  provider: string,
  model: string,
  body: Json,
  transport: "openai" | "anthropic" = "openai"
) =>
  new GlmExecutor(provider).transformForTransport(
    model,
    structuredClone(body),
    true,
    creds as never,
    transport
  ) as Json;

// ---- the client's thinking type against the connection default (glmt: adaptive) -------------
{
  const enabled = transform("glmt", "glm-5.1", {
    model: "glm-5.1",
    messages: msgs,
    thinking: { type: "enabled", budget_tokens: 4096 },
  });
  check(
    "thinking: the client's enabled stays enabled",
    enabled.thinking?.type === "enabled" && enabled.thinking?.budget_tokens === 4096,
    JSON.stringify(enabled.thinking)
  );
  const disabled = transform("glmt", "glm-5.1", {
    model: "glm-5.1",
    messages: msgs,
    thinking: { type: "disabled" },
  });
  check("thinking: the client's disabled stays disabled", disabled.thinking?.type === "disabled");
  const none = transform("glmt", "glm-5.1", { model: "glm-5.1", messages: msgs });
  check(
    "thinking: no client thinking gets the connection type",
    none.thinking?.type === "adaptive",
    JSON.stringify(none.thinking)
  );
  const typeless = transform("glmt", "glm-5.1", {
    model: "glm-5.1",
    messages: msgs,
    thinking: { budget_tokens: 3000 },
  });
  check(
    "thinking: a client thinking without a type gets the connection type, its fields kept",
    typeless.thinking?.type === "adaptive" && typeless.thinking?.budget_tokens === 3000,
    JSON.stringify(typeless.thinking)
  );
  const plain = transform("glm", "glm-5.1", { model: "glm-5.1", messages: msgs });
  check("thinking: a connection without a type adds nothing", plain.thinking === undefined);
}

// ---- the Anthropic transport always has a valid budget ---------------------------------------
{
  const high = transform(
    "glm",
    "glm-5.2-high",
    { model: "glm-5.2-high", messages: msgs },
    "anthropic"
  );
  check(
    "anthropic: glm-5.2-high gets the high budget",
    high.thinking?.type === "enabled" && high.thinking?.budget_tokens === 24576,
    JSON.stringify(high.thinking)
  );
  check("anthropic: the base model id goes upstream", high.model === "glm-5.2");
  const max = transform(
    "glm",
    "glm-5.2-max",
    { model: "glm-5.2-max", messages: msgs },
    "anthropic"
  );
  check(
    "anthropic: glm-5.2-max fills the output budget but leaves room for the answer",
    max.thinking?.budget_tokens === max.max_tokens - 1024,
    `${max.thinking?.budget_tokens} of ${max.max_tokens}`
  );
  const small = transform(
    "glm",
    "glm-5.2-high",
    { model: "glm-5.2-high", messages: msgs, max_tokens: 3000 },
    "anthropic"
  );
  check(
    "anthropic: a small max_tokens clamps the budget",
    small.thinking?.budget_tokens === 3000 - 1024 && small.max_tokens === 3000,
    JSON.stringify({ thinking: small.thinking, max: small.max_tokens })
  );
  const tiny = transform(
    "glm",
    "glm-5.2-high",
    { model: "glm-5.2-high", messages: msgs, max_tokens: 1500 },
    "anthropic"
  );
  check(
    "anthropic: no room for the minimum budget drops thinking instead of sending it invalid",
    tiny.thinking === undefined,
    JSON.stringify(tiny.thinking)
  );
  const client = transform(
    "glm",
    "glm-5.2-high",
    { model: "glm-5.2-high", messages: msgs, thinking: { type: "enabled", budget_tokens: 5000 } },
    "anthropic"
  );
  check(
    "anthropic: the client's own budget is kept",
    client.thinking?.budget_tokens === 5000,
    JSON.stringify(client.thinking)
  );
  const plain = transform("glm", "glm-5.1", { model: "glm-5.1", messages: msgs }, "anthropic");
  check(
    "anthropic: no thinking asked, none sent",
    plain.thinking === undefined ||
      plain.thinking.type !== "enabled" ||
      plain.thinking.budget_tokens > 0,
    JSON.stringify(plain.thinking)
  );
  const anyEnabled = [high, max, small, client].every(
    (b) =>
      b.thinking?.type !== "enabled" ||
      (b.thinking.budget_tokens >= 1024 && b.thinking.budget_tokens < b.max_tokens)
  );
  check("anthropic: every enabled thinking has 1024 <= budget < max_tokens", anyEnabled);
}

// ---- GLM's start timer: a reasoning request gets the raised floor ----------------------------
{
  const realFetch = globalThis.fetch;
  globalThis.fetch = ((_url: unknown, init: RequestInit = {}) =>
    new Promise<Response>((resolve, reject) => {
      const timer = setTimeout(
        () =>
          resolve(
            new Response(JSON.stringify({ choices: [] }), {
              headers: { "content-type": "application/json" },
            })
          ),
        150
      );
      init.signal?.addEventListener("abort", () => {
        clearTimeout(timer);
        reject(init.signal?.reason ?? new Error("aborted"));
      });
    })) as typeof fetch;
  try {
    const makeExecutor = (requestDefaults?: Json) => {
      const executor = new GlmExecutor("glm");
      // A short configured start timeout, so the raised floor (180 s) is what decides.
      (executor as unknown as { config: Json }).config = {
        ...(executor as unknown as { config: Json }).config,
        timeoutMs: 40,
        ...(requestDefaults ? { requestDefaults } : {}),
      };
      return executor;
    };
    const send = async (
      body: Json,
      model = "glm-5.1",
      transport: "openai" | "anthropic" = "openai",
      requestDefaults?: Json
    ) => {
      const executor = makeExecutor(requestDefaults);
      try {
        const out = await (
          executor as unknown as { executeTransport: (i: unknown, t: string) => Promise<Json> }
        ).executeTransport(
          { model, body, stream: false, credentials: creds, clientHeaders: {} },
          transport
        );
        return `status ${out.response.status}`;
      } catch (error) {
        return String((error as Error)?.name || error);
      }
    };
    const normal = await send({ model: "glm-5.1", messages: msgs });
    check(
      "timer: a normal request still times out at the configured start timeout",
      normal === "TimeoutError",
      normal
    );
    for (const body of [
      { reasoning_effort: "high" },
      { reasoning_effort: "max" },
      { thinking: { type: "enabled", budget_tokens: 2048 } },
    ]) {
      const got = await send({ model: "glm-5.1", messages: msgs, ...body });
      check(`timer: ${JSON.stringify(body)} waits past it`, got === "status 200", got);
    }
    const low = await send({ model: "glm-5.1", messages: msgs, reasoning_effort: "low" });
    check("timer: a low effort keeps the configured timeout", low === "TimeoutError", low);

    // The effort-tier models think at high or max effort although the body names no effort.
    for (const model of ["glm-5.2-high", "glm-5.2-max"]) {
      const got = await send({ model, messages: msgs }, model, "anthropic");
      check(`timer: ${model} with an effort-free body waits past it`, got === "status 200", got);
    }
    // Even when a tiny max_tokens leaves no room for a thinking block in the sent body.
    const tiny = await send(
      { model: "glm-5.2-max", messages: msgs, max_tokens: 64 },
      "glm-5.2-max",
      "anthropic"
    );
    check("timer: glm-5.2-max with a tiny max_tokens waits past it", tiny === "status 200", tiny);
    // A connection whose default thinking type turns thinking on.
    for (const transport of ["openai", "anthropic"] as const) {
      const got = await send({ model: "glm-5.1", messages: msgs }, "glm-5.1", transport, {
        thinkingType: "enabled",
      });
      check(
        `timer: a connection default thinking "enabled" waits past it (${transport})`,
        got === "status 200",
        got
      );
    }
    const plainAnthropic = await send({ model: "glm-5.1", messages: msgs }, "glm-5.1", "anthropic");
    check(
      "timer: a plain request on the Anthropic transport keeps the configured timeout",
      plainAnthropic === "TimeoutError",
      plainAnthropic
    );

    // The same decision without a request, for a caller that has only the model and the body.
    const wants = (model: string, body: Json, requestDefaults?: Json) =>
      (
        makeExecutor(requestDefaults) as unknown as {
          wantsHighReasoningStart: (m: string, b: unknown) => boolean;
        }
      ).wantsHighReasoningStart(model, body);
    const decisions: Array<[string, boolean, boolean]> = [
      ["plain glm-5.1", wants("glm-5.1", { messages: msgs }), false],
      ["glm-5.2-max", wants("glm-5.2-max", { messages: msgs }), true],
      ["glm-5.2-high", wants("glm-5.2-high", { messages: msgs }), true],
      ["client high effort", wants("glm-5.1", { messages: msgs, reasoning_effort: "high" }), true],
      ["default enabled", wants("glm-5.1", { messages: msgs }, { thinkingType: "enabled" }), true],
      [
        "default adaptive, client low effort",
        wants("glm-5.1", { messages: msgs, reasoning_effort: "low" }, { thinkingType: "adaptive" }),
        false,
      ],
      [
        "client disabled wins over default enabled",
        wants(
          "glm-5.1",
          { messages: msgs, thinking: { type: "disabled" } },
          { thinkingType: "enabled" }
        ),
        false,
      ],
      [
        "non-object thinking keeps the default off",
        wants("glm-5.1", { messages: msgs, thinking: "on" }, { thinkingType: "enabled" }),
        false,
      ],
      ["no body", wants("glm-5.1", null as unknown as Json, { thinkingType: "enabled" }), false],
    ];
    for (const [name, got, want] of decisions) {
      check(`decision: ${name} -> ${want}`, got === want, String(got));
    }
  } finally {
    globalThis.fetch = realFetch;
  }
}

write(failed === 0 ? "PASS  check-handoff-executors-services-glm" : `FAIL  ${failed} case(s)`);
process.exit(failed === 0 ? 0 : 1);
