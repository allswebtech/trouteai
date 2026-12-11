// handleChatCore end to end, with fetch answering in place of the provider:
// - The final context gate refuses (400 "prompt is too long") and clamps the output fields only
//   against a window really known for the model (a model-specific source or an environment
//   override). An uncataloged model of a custom OpenAI-compatible provider has only the generic
//   default, so a prompt over it goes to the provider unchanged, max_tokens included.
// - The longer start timeout of a high-effort reasoning turn holds on the request path too, not
//   only inside the helper: with a 150 ms start timeout and an upstream that answers after 600 ms,
//   a high-effort request gets its answer (streamed and not), a low-effort one is cut.
// - A provider error on a streamed request carries the provider's own headers to the client:
//   request id, x-should-retry, rate-limit and plan-usage figures, and retry-after on a 429.
// - The live per-key token counter (computeBillableTokens) adds reasoning tokens for a provider
//   that reports them beside the output, or when they are more than the output (separate
//   buckets), the same rule as the SQL that rebuilds the window from history
//   (reasoningBesideOutputSql).
// Fake data only; no network. Run from the repository root:
//   sh tests/checks/run.sh check-chatcore-final-gates.mts
process.on("warning", () => {});
for (const level of ["log", "info", "debug", "warn", "error"] as const) console[level] = () => {};
const { handleChatCore } = await import("../../open-sse/handlers/chatCore.ts");
const { initTranslators } = await import("../../open-sse/translator/index.ts");
const { getExecutor } = await import("../../open-sse/executors/index.ts");
await initTranslators();

let failed = 0;
const check = (name: string, ok: boolean, detail = "") => {
  if (!ok) failed++;
  process.stdout.write(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}\n`);
};

const quiet = { info() {}, warn() {}, debug() {}, error() {} };
const openAiAnswer = {
  id: "c1",
  object: "chat.completion",
  choices: [{ index: 0, message: { role: "assistant", content: "ok" }, finish_reason: "stop" }],
  usage: { prompt_tokens: 3, completion_tokens: 1, total_tokens: 4 },
};
const openAiSse =
  `data: ${JSON.stringify({ id: "c1", object: "chat.completion.chunk", choices: [{ index: 0, delta: { role: "assistant", content: "ok" }, finish_reason: null }] })}\n\n` +
  `data: ${JSON.stringify({ id: "c1", object: "chat.completion.chunk", choices: [{ index: 0, delta: {}, finish_reason: "stop" }], usage: { prompt_tokens: 3, completion_tokens: 1, total_tokens: 4 } })}\n\n` +
  "data: [DONE]\n\n";

type Upstream = (init: { body?: string; signal?: AbortSignal }) => Promise<Response>;

async function send(opts: {
  provider: string;
  model: string;
  body: Record<string, unknown>;
  endpoint?: string;
  providerSpecificData?: Record<string, unknown>;
  upstream: Upstream;
}) {
  const sent: any[] = [];
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async (_url: unknown, init: { body?: string; signal?: AbortSignal } = {}) => {
    try {
      sent.push(JSON.parse(String(init.body || "null")));
    } catch {
      sent.push(null);
    }
    return opts.upstream(init);
  }) as never;
  const started = Date.now();
  try {
    const result: any = await handleChatCore({
      body: structuredClone(opts.body),
      modelInfo: { provider: opts.provider, model: opts.model },
      credentials: {
        apiKey: "fake-api-key-0000",
        ...(opts.providerSpecificData ? { providerSpecificData: opts.providerSpecificData } : {}),
      },
      clientRawRequest: {
        endpoint: opts.endpoint ?? "/v1/chat/completions",
        body: opts.body,
        headers: {},
      },
      log: quiet,
    } as never);
    const text = result?.response ? await result.response.text() : "";
    return {
      sent,
      text,
      status: result?.response?.status ?? result?.status ?? 0,
      headers: result?.response?.headers as Headers | undefined,
      ms: Date.now() - started,
    };
  } finally {
    globalThis.fetch = realFetch;
  }
}

const json200: Upstream = async () =>
  new Response(JSON.stringify(openAiAnswer), {
    status: 200,
    headers: { "content-type": "application/json" },
  });

// ---- The final context gate: only a known window is enforced ----------------------------------
{
  // About 160,000 tokens at characters / 4: clearly over a 128,000 window.
  const BIG = "lorem ipsum ".repeat(53400);
  const body = (model: string) => ({
    model,
    stream: false,
    max_tokens: 100000,
    messages: [{ role: "user", content: BIG }],
  });
  const compat = {
    provider: "openai-compatible-gatecheck",
    model: "uncataloged-model-x",
    providerSpecificData: { baseUrl: "https://compat.example.test/v1" },
  };

  const unknown = await send({ ...compat, body: body(compat.model), upstream: json200 });
  check(
    "uncataloged model (generic 128000 default): a 160k-token prompt goes to the provider",
    unknown.status === 200 && unknown.sent.length === 1,
    `status=${unknown.status} sent=${unknown.sent.length}`
  );
  check(
    "uncataloged model: max_tokens is not clamped to the guessed window",
    unknown.sent[0]?.max_tokens === 100000 || unknown.sent[0]?.max_completion_tokens === 100000,
    JSON.stringify({
      max_tokens: unknown.sent[0]?.max_tokens,
      max_completion_tokens: unknown.sent[0]?.max_completion_tokens,
    })
  );
  check(
    "uncataloged model: the prompt reaches the provider whole",
    String(unknown.sent[0]?.messages?.[0]?.content ?? "").length === BIG.length,
    `${String(unknown.sent[0]?.messages?.[0]?.content ?? "").length} of ${BIG.length} characters`
  );

  // The same provider with its window declared (environment override): now it is known.
  process.env.CONTEXT_LENGTH_OPENAI_COMPATIBLE_GATECHECK = "128000";
  try {
    const known = await send({ ...compat, body: body(compat.model), upstream: json200 });
    check(
      "declared window: the same prompt is refused locally with 400 prompt is too long",
      known.status === 400 && known.sent.length === 0 && /too long/i.test(known.text),
      `status=${known.status} sent=${known.sent.length} ${known.text.slice(0, 120)}`
    );
    const small = await send({
      ...compat,
      body: { ...body(compat.model), messages: [{ role: "user", content: "hi" }] },
      upstream: json200,
    });
    const out = small.sent[0]?.max_tokens ?? small.sent[0]?.max_completion_tokens;
    check(
      "declared window: a small prompt passes and its output fields fit the window",
      small.status === 200 && typeof out === "number" && out <= 128000,
      `status=${small.status} out=${out}`
    );
  } finally {
    delete process.env.CONTEXT_LENGTH_OPENAI_COMPATIBLE_GATECHECK;
  }

  // A model whose window is catalogued (gpt-4o, 128000) is still refused.
  const catalogued = await send({
    provider: "openai",
    model: "gpt-4o",
    body: body("gpt-4o"),
    upstream: json200,
  });
  check(
    "catalogued window (openai gpt-4o): the 160k-token prompt is refused locally",
    catalogued.status === 400 && catalogued.sent.length === 0,
    `status=${catalogued.status} sent=${catalogued.sent.length}`
  );

  // An empty conversation is not refused by the gate either way.
  const empty = await send({
    ...compat,
    body: { model: compat.model, stream: false, messages: [{ role: "user", content: "" }] },
    upstream: json200,
  });
  check("an empty prompt goes to the provider", empty.status === 200, `status=${empty.status}`);
}

// ---- High-effort reasoning start floor on the request path ------------------------------------
{
  const SHORT_MS = 150;
  const UPSTREAM_DELAY_MS = 600;
  const executor = (await getExecutor("openai")) as any;
  const savedConfig = executor.config;
  executor.config = { ...savedConfig, timeoutMs: SHORT_MS };
  const late =
    (stream: boolean): Upstream =>
    (init) =>
      new Promise((resolve, reject) => {
        const timer = setTimeout(
          () =>
            resolve(
              stream
                ? new Response(openAiSse, {
                    status: 200,
                    headers: { "content-type": "text/event-stream" },
                  })
                : new Response(JSON.stringify(openAiAnswer), {
                    status: 200,
                    headers: { "content-type": "application/json" },
                  })
            ),
          UPSTREAM_DELAY_MS
        );
        init.signal?.addEventListener(
          "abort",
          () => {
            clearTimeout(timer);
            reject(init.signal?.reason ?? new Error("aborted"));
          },
          { once: true }
        );
      });
  // o3 is a reasoning model, so its reasoning_effort reaches the provider as sent.
  const ask = (effort: string, stream: boolean) =>
    send({
      provider: "openai",
      model: "o3",
      body: {
        model: "o3",
        stream,
        reasoning_effort: effort,
        messages: [{ role: "user", content: "hi" }],
      },
      upstream: late(stream),
    });
  try {
    const low = await ask("low", false);
    check(
      "request path, low effort: the start timeout still cuts a late upstream",
      low.status !== 200 && low.ms < UPSTREAM_DELAY_MS + 400,
      `status=${low.status} ms=${low.ms} effort sent=${low.sent[0]?.reasoning_effort}`
    );
    const high = await ask("high", false);
    check(
      "request path, high effort, not streamed: the outer start timer has the reasoning floor",
      high.status === 200 && high.ms >= UPSTREAM_DELAY_MS,
      `status=${high.status} ms=${high.ms} effort sent=${high.sent[0]?.reasoning_effort}`
    );
    const highStream = await ask("high", true);
    check(
      "request path, high effort, streamed: the answer arrives",
      highStream.status === 200 && /"ok"/.test(highStream.text),
      `status=${highStream.status} ms=${highStream.ms} effort sent=${highStream.sent[0]?.reasoning_effort}`
    );
  } finally {
    executor.config = savedConfig;
  }
}

// ---- Provider error headers on a streamed request ---------------------------------------------
{
  const providerHeaders = (status: number) => ({
    "content-type": "application/json",
    "request-id": "req_fake_123",
    "x-should-retry": "true",
    "anthropic-ratelimit-unified-status": "rejected",
    "anthropic-ratelimit-unified-reset": "1900000000",
    "x-ratelimit-remaining-requests": "0",
    "retry-after": "1",
    "x-internal-secret-ish": "never-forwarded",
  });
  const failing =
    (status: number): Upstream =>
    async () =>
      new Response(
        JSON.stringify({
          type: "error",
          error: {
            type: status === 429 ? "rate_limit_error" : "api_error",
            message: "fake failure",
          },
        }),
        { status, headers: providerHeaders(status) }
      );
  const claudeBody = {
    model: "claude-sonnet-4-5",
    max_tokens: 50,
    stream: true,
    messages: [{ role: "user", content: "hi" }],
  };
  const limited = await send({
    provider: "anthropic",
    model: "claude-sonnet-4-5",
    body: claudeBody,
    endpoint: "/v1/messages",
    upstream: failing(429),
  });
  const h = limited.headers;
  check(
    "streamed 429: the client gets the 429",
    limited.status === 429,
    `status=${limited.status}`
  );
  check(
    "streamed 429: request id, x-should-retry and rate-limit headers are the provider's",
    h?.get("request-id") === "req_fake_123" &&
      h?.get("x-should-retry") === "true" &&
      h?.get("anthropic-ratelimit-unified-status") === "rejected" &&
      h?.get("anthropic-ratelimit-unified-reset") === "1900000000" &&
      h?.get("x-ratelimit-remaining-requests") === "0",
    JSON.stringify(h ? Object.fromEntries(h.entries()) : null)
  );
  check(
    "streamed 429: retry-after is passed on",
    h?.get("retry-after") != null,
    `retry-after=${h?.get("retry-after")}`
  );
  check(
    "streamed 429: other provider headers are not copied",
    h?.get("x-internal-secret-ish") == null,
    `${h?.get("x-internal-secret-ish")}`
  );

  const broken = await send({
    provider: "anthropic",
    model: "claude-sonnet-4-5",
    body: claudeBody,
    endpoint: "/v1/messages",
    upstream: failing(400),
  });
  check(
    "streamed 400: the provider's request id and x-should-retry come through",
    broken.status === 400 &&
      broken.headers?.get("request-id") === "req_fake_123" &&
      broken.headers?.get("x-should-retry") === "true" &&
      broken.headers?.get("x-internal-secret-ish") == null,
    `status=${broken.status} ${JSON.stringify(broken.headers ? Object.fromEntries(broken.headers.entries()) : null)}`
  );
}

// ---- Billable tokens: the live counter and the history rebuild agree ---------------------------
{
  const { computeBillableTokens } =
    await import("../../open-sse/handlers/chatCore/upstreamTimeouts.ts");
  const { reasoningBesideOutputSql } = await import("../../src/lib/usage/costCalculator.ts");
  const { DatabaseSync } = await import("node:sqlite");
  const db = new DatabaseSync(":memory:");
  db.exec(
    "CREATE TABLE h (provider TEXT, tokens_input INT, tokens_output INT, tokens_reasoning INT)"
  );
  const rebuilt = (provider: string | null, input: number, output: number, reasoning: number) => {
    db.exec("DELETE FROM h");
    db.prepare("INSERT INTO h VALUES (?, ?, ?, ?)").run(provider, input, output, reasoning);
    const row = db
      .prepare(
        `SELECT COALESCE(SUM(COALESCE(tokens_input, 0) + COALESCE(tokens_output, 0) + ${reasoningBesideOutputSql()}), 0) AS total FROM h`
      )
      .get() as { total: number };
    return Number(row.total);
  };
  const cases: Array<[string, string | null, Record<string, unknown>, number]> = [
    // Beside the output and smaller than it: still billed on top.
    [
      "xai, reasoning 300 below output 500",
      "xai",
      { prompt_tokens: 1000, completion_tokens: 500, reasoning_tokens: 300 },
      1800,
    ],
    [
      "xai, reasoning 949 above output 125",
      "xai",
      { prompt_tokens: 1000, completion_tokens: 125, reasoning_tokens: 949 },
      2074,
    ],
    // Inside the output: never added again.
    [
      "kiro, reasoning inside output",
      "kiro",
      {
        prompt_tokens: 1000,
        completion_tokens: 500,
        completion_tokens_details: { reasoning_tokens: 300 },
      },
      1500,
    ],
    // More reasoning than output cannot be inside it: separate buckets, both counted.
    [
      "openai, reasoning 900 above output 500",
      "openai",
      {
        prompt_tokens: 1000,
        completion_tokens: 500,
        completion_tokens_details: { reasoning_tokens: 900 },
      },
      2400,
    ],
    [
      "openai-compatible, reasoning 50 above output 10",
      "openai-compatible-x",
      { prompt_tokens: 0, completion_tokens: 10, reasoning_tokens: 50 },
      60,
    ],
    [
      "kiro, reasoning equal to the output stays inside",
      "kiro",
      { prompt_tokens: 0, completion_tokens: 40, completion_tokens_details: { reasoning_tokens: 40 } },
      40,
    ],
    ["no reasoning at all", "openai", { prompt_tokens: 7, completion_tokens: 3 }, 10],
    ["empty usage", "xai", {}, 0],
  ];
  for (const [name, provider, usage, want] of cases) {
    const live = computeBillableTokens(usage, provider);
    check(`billable tokens, ${name}: live counter ${want}`, live === want, String(live));
  }
  for (const [provider, input, output, reasoning] of [
    ["xai", 1000, 500, 300],
    ["kiro", 1000, 500, 300],
    ["openai", 1000, 500, 900],
    ["openai", 1000, 500, 500],
    ["openai-compatible-x", 0, 10, 50],
  ] as Array<[string, number, number, number]>) {
    const usage = { prompt_tokens: input, completion_tokens: output, reasoning_tokens: reasoning };
    const live = computeBillableTokens(usage, provider);
    const seed = rebuilt(provider, input, output, reasoning);
    check(
      `billable tokens, ${provider}: the live counter equals the history rebuild`,
      live === seed,
      `live ${live}, rebuilt ${seed}`
    );
  }
  db.close();
}

process.stdout.write(failed === 0 ? "PASS  all\n" : `FAIL  ${failed} case(s)\n`);
process.exit(failed === 0 ? 0 : 1);
