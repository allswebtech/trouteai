// Executors after the 1.2.0 sync: our fixes kept next to upstream's new code.
// - The first-byte timer: a streamed request is capped (upstream), a high-effort reasoning request
//   still gets the raised floor (ours).
// - A 429 whose limit outlasts the short retry is answered at once.
// - Retry and recovery log lines name the URL without its query (a key can travel there).
// - The redact-thinking beta: our TROUTEAI_ switch still opts a subscription request in, an
//   emptied header is removed, a connection that opted in keeps it.
// - Bedrock cache points only for the models that take them, a 1h ttl only on Claude 4.5+.
// - A Claude setup token saved as the key goes as a bearer token, never as x-api-key.
// - Codex: the session_id header and prompt_cache_key carry one id for a derived key; the
//   account-wide workspace id never becomes the session_id.
// - GitHub: a system message of parts keeps its parts when the format instruction is added.
// - The output cap of a reasoning request: a missing cap stays missing, a zero or negative one
//   gets the 4096 floor.
// No network. Run from the repository root:
//   sh tests/checks/run.sh check-executors-port.mts
for (const level of ["log", "info", "debug", "warn"] as const) console[level] = () => {};

const { BaseExecutor, rateLimitOutlastsRetry } = await import("../../open-sse/executors/base.ts");
const { urlWithoutQuery } = await import("../../open-sse/executors/base/urlForLog.ts");
const redact = await import("../../open-sse/executors/base/redactThinkingBeta.ts");
const { bedrockCachePointSupport } = await import("../../open-sse/executors/bedrock.ts");
const { DefaultExecutor } = await import("../../open-sse/executors/default.ts");
const { CodexExecutor } = await import("../../open-sse/executors/codex.ts");
const { GithubExecutor } = await import("../../open-sse/executors/github.ts");

let failed = 0;
const check = (name: string, ok: boolean, detail = "") => {
  if (!ok) failed++;
  process.stdout.write(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}\n`);
};
type Json = Record<string, any>;

// First-byte timer.
{
  const ex = (timeoutMs: number) => new BaseExecutor("openai", { timeoutMs });
  const high = { reasoning_effort: "high" };
  const low = { reasoning_effort: "low" };
  const big = ex(600_000);
  check(
    "a streamed request is capped",
    big.getFetchStartTimeoutMs(low, true) === 110_000,
    String(big.getFetchStartTimeoutMs(low, true))
  );
  check(
    "a streamed high-effort request keeps the reasoning floor over the cap",
    big.getFetchStartTimeoutMs(high, true) === 180_000,
    String(big.getFetchStartTimeoutMs(high, true))
  );
  check(
    "a request not streamed keeps its own timeout",
    big.getFetchStartTimeoutMs(low) === 600_000
  );
  const small = ex(60_000);
  check("a high-effort request gets the floor", small.getFetchStartTimeoutMs(high) === 180_000);
  check("a low-effort request keeps 60 s", small.getFetchStartTimeoutMs(low, true) === 60_000);
  check(
    "adaptive thinking without an effort counts as high",
    small.getFetchStartTimeoutMs({ thinking: { type: "adaptive" } }) === 180_000
  );
  const policy = big.fetchStartTimeoutPolicy(high, true);
  check(
    "the log reports the effective value",
    policy.timeoutMs === 180_000 && policy.baseTimeoutMs === 600_000,
    JSON.stringify(policy)
  );
  check(
    "an empty or odd body keeps the normal timer",
    small.getFetchStartTimeoutMs(null) === 60_000
  );
}

// A 429 that outlasts the retry.
check(
  "a used-up usage window is answered at once",
  rateLimitOutlastsRetry(new Headers({ "anthropic-ratelimit-unified-status": "rejected" }), 2000)
);
check(
  "a long retry-after is answered at once",
  rateLimitOutlastsRetry(new Headers({ "retry-after": "60" }), 2000)
);
check(
  "a retry-after date in the future is read",
  rateLimitOutlastsRetry(
    new Headers({ "retry-after": new Date(Date.now() + 60_000).toUTCString() }),
    2000
  )
);
check(
  "a short or missing hint keeps the retry",
  !rateLimitOutlastsRetry(new Headers({ "retry-after": "1" }), 2000) &&
    !rateLimitOutlastsRetry(new Headers({}), 2000) &&
    !rateLimitOutlastsRetry(null, 2000) &&
    !rateLimitOutlastsRetry(new Headers({ "retry-after": "soon" }), 2000)
);

// URLs in log lines.
check(
  "the query is dropped",
  urlWithoutQuery("https://h.example/v1/m:gen?key=SECRET&alt=sse") === "https://h.example/v1/m:gen"
);
check(
  "a URL without a query stays",
  urlWithoutQuery("https://h.example/v1") === "https://h.example/v1"
);
check("an empty URL stays empty", urlWithoutQuery("") === "");

// Redact-thinking beta.
{
  const body = { thinking: { type: "enabled", display: "summarized" } };
  const headers = () => ({ "anthropic-beta": "redact-thinking-2026-02-12" });
  const env = { TROUTEAI_CLAUDE_OAUTH_SUMMARIZED_THINKING_UNREDACTED: "true" };
  check(
    "our switch opts a subscription request in",
    redact.isClaudeOAuthSummarizedThinkingUnredacted(env)
  );
  check("off without the switch", !redact.isClaudeOAuthSummarizedThinkingUnredacted({}));
  const h1 = headers();
  redact.stripRedactThinkingBetaForVisibleThinking(h1, body, null, { claudeOAuth: true, env: {} });
  check("a subscription request keeps its beta by default", h1["anthropic-beta"] !== undefined);
  const h2: Record<string, string> = headers();
  redact.stripRedactThinkingBetaForVisibleThinking(h2, body, null, { claudeOAuth: true, env });
  check(
    "with the switch an emptied header is removed",
    !("anthropic-beta" in h2),
    JSON.stringify(h2)
  );
  const h3 = headers();
  redact.stripRedactThinkingBetaForVisibleThinking(h3, body, null, {
    connectionOptedIn: true,
    env: {},
  });
  check("a connection that opted in keeps the beta", h3["anthropic-beta"] !== undefined);
  const h4: Record<string, string> = { "anthropic-beta": "a-1,redact-thinking-2026-02-12" };
  redact.stripRedactThinkingBetaForVisibleThinking(h4, body, null, { env: {} });
  check("an API-key request drops only the redact beta", h4["anthropic-beta"] === "a-1");
}

// Bedrock cache points.
{
  const s = (m: string) => JSON.stringify(bedrockCachePointSupport(m));
  check(
    "Claude 3 Haiku takes none",
    bedrockCachePointSupport("anthropic.claude-3-haiku-20240307-v1:0") === false
  );
  check(
    "Claude 3.7 Sonnet takes 5m",
    s("anthropic.claude-3-7-sonnet-20250219-v1:0") === '{"ttl1h":false}'
  );
  check(
    "Claude Opus 4.5 takes 1h",
    s("us.anthropic.claude-opus-4-5-20251101-v1:0") === '{"ttl1h":true}'
  );
  check("Nova Pro takes 5m", s("amazon.nova-pro-v1:0") === '{"ttl1h":false}');
  check("another model takes none", bedrockCachePointSupport("meta.llama3-70b") === false);
  check("no model takes none", bedrockCachePointSupport(undefined) === false);
}

// A setup token saved as the key.
{
  for (const provider of ["claude", "anthropic"]) {
    const ex = new DefaultExecutor(provider);
    const h = ex.buildHeaders({ apiKey: "sk-ant-oat01-made-up" } as never, false) as Json;
    check(
      `${provider}: a setup token goes as a bearer token`,
      h.Authorization === "Bearer sk-ant-oat01-made-up" && h["x-api-key"] === undefined,
      JSON.stringify(Object.keys(h))
    );
    const k = ex.buildHeaders({ apiKey: "sk-ant-api03-made-up" } as never, false) as Json;
    check(
      `${provider}: an API key still goes as x-api-key`,
      k["x-api-key"] === "sk-ant-api03-made-up"
    );
  }
}

// Codex: one id for the session header and the cache key.
{
  const executor = new CodexExecutor();
  const creds = {
    accessToken: "made-up",
    connectionId: "conn-x",
    providerSpecificData: { workspaceId: "ws-9" },
  };
  const body = {
    model: "gpt-5.3-codex",
    instructions: "Be careful.",
    input: [{ type: "message", role: "user", content: [{ type: "input_text", text: "Fix it" }] }],
  };
  const prepared = executor.withCodexClientIdentity({
    model: "gpt-5.3-codex",
    body: structuredClone(body),
    stream: true,
    credentials: creds,
  } as never) as { body: unknown; credentials: Json };
  const out = (await executor.transformRequest(
    "gpt-5.3-codex",
    prepared.body,
    true,
    prepared.credentials as never
  )) as Json;
  const headers = executor.buildHeaders(prepared.credentials as never, true) as Json;
  check(
    "the session_id header is the derived cache key",
    typeof out.prompt_cache_key === "string" && headers.session_id === out.prompt_cache_key,
    `${headers.session_id} / ${out.prompt_cache_key}`
  );
  check("the key is not the workspace id", out.prompt_cache_key !== "ws-9");
  check(
    "the stored key never goes upstream in the body",
    !JSON.stringify(out).includes("_trouteaiCodexConversationKey")
  );
  const empty = executor.withCodexClientIdentity({
    model: "gpt-5.3-codex",
    body: {},
    stream: true,
    credentials: creds,
  } as never) as { credentials: Json };
  const emptyHeaders = executor.buildHeaders(empty.credentials as never, true) as Json;
  check(
    "a request with nothing to key on gets no workspace session_id",
    emptyHeaders.session_id !== "ws-9",
    String(emptyHeaders.session_id)
  );
}

// GitHub: a system message of parts.
{
  const gh = new GithubExecutor();
  const parts = [{ type: "text", text: "Rules" }];
  const out = gh.injectResponseFormat(
    [
      { role: "system", content: parts },
      { role: "user", content: "hi" },
    ],
    { type: "json_object" }
  ) as Json[];
  check(
    "the parts stay parts with the instruction added",
    Array.isArray(out[0].content) &&
      out[0].content[0].text === "Rules" &&
      String(out[0].content[1]?.text).includes("valid JSON")
  );
  check("the client's array is not changed", parts.length === 1);
  const str = gh.injectResponseFormat([{ role: "system", content: "Rules" }], {
    type: "json_object",
  }) as Json[];
  check(
    "a text system message gets the instruction",
    String(str[0].content).startsWith("Rules\n\n")
  );
}

// The output cap of a reasoning request: a positive client cap stays, a missing one stays missing
// (a made-up 4096 would cut long answers), a zero or negative one is refused upstream, so it gets
// the 4096 floor even when the model's real limit is not known.
{
  const kilo = new DefaultExecutor("kilocode");
  const kiloModel = "deepseek/deepseek-v4-pro-0813";
  const floor = (body: Json) => kilo.ensureThinkingBudget({ model: kiloModel, ...body }, kiloModel);
  check(
    "thinking floor: a zero cap gets 4096",
    floor({ reasoning_effort: "high", max_tokens: 0 }).max_tokens === 4096
  );
  const negative = floor({ reasoning_effort: "high", max_completion_tokens: -5 });
  check(
    "thinking floor: a negative max_completion_tokens gets 4096 under its own key",
    negative.max_completion_tokens === 4096 && !("max_tokens" in negative)
  );
  check(
    "thinking floor: a missing cap stays missing",
    !("max_tokens" in floor({ reasoning_effort: "high" }))
  );
  check(
    "thinking floor: a client cap of 512 stays",
    floor({ reasoning_effort: "high", max_tokens: 512 }).max_tokens === 512
  );
  const reka = new DefaultExecutor("reka");
  check(
    "thinking floor: an always-reasoning model without a cap gets its own limit",
    reka.ensureThinkingBudget({ model: "reka-flash-3" }, "reka-flash-3").max_tokens === 8192
  );
  check(
    "thinking floor: a zero cap on a model with a known limit gets 4096",
    reka.ensureThinkingBudget({ model: "reka-flash-3", max_tokens: 0 }, "reka-flash-3")
      .max_tokens === 4096
  );
  const unknown = kilo.ensureThinkingBudget(
    { model: "no-such-model", max_tokens: 0, reasoning_effort: "high" },
    "no-such-model"
  );
  check(
    "thinking floor: a model the registry does not know is left alone",
    unknown.max_tokens === 0
  );
}

process.stdout.write(failed === 0 ? "PASS  check-executors-port\n" : `FAIL  ${failed} case(s)\n`);
process.exit(failed === 0 ? 0 : 1);
