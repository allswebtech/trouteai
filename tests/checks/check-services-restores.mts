// Fixes of ours in open-sse/services that the upstream merge had dropped, checked on the merged
// code: a mid-stream continuation that only adds the missing text is kept and a restart is not
// glued on, model and provider names are looked up as own entries only, retired-model
// successors stay off unless switched on, the dedup hash keeps tenants and server decisions
// apart, cache sweeps pause while idle, a null content block does not break word obfuscation
// and Kimi's `utilization` is the used share.
// In-process, fake streams and a stubbed fetch only; no network. Run from the repository root:
//   sh tests/checks/run.sh check-services-restores.mts
import { readFileSync } from "node:fs";

for (const level of ["log", "info", "debug", "warn"] as const) console[level] = () => {};
const write = (line: string) => process.stdout.write(line + "\n");
let failed = 0;
const check = (name: string, ok: boolean, detail = "") => {
  if (!ok) failed++;
  write(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`);
};

// ── 1. Mid-stream continuation: resume kept, restart refused ──────────────────────────────
{
  const { createRecoverableStream } = await import("../../open-sse/services/streamRecovery.ts");
  const enc = new TextEncoder();
  const dec = new TextDecoder();
  const delta = (content: string) =>
    `data: ${JSON.stringify({ choices: [{ index: 0, delta: { content } }] })}\n\n`;
  const finish = 'data: {"choices":[{"index":0,"delta":{},"finish_reason":"stop"}]}\n\n';
  const done = "data: [DONE]\n\n";
  const upstream = (chunks: string[], end: "close" | "reset") => {
    let i = 0;
    return new ReadableStream<Uint8Array>({
      pull(c) {
        if (i < chunks.length) return c.enqueue(enc.encode(chunks[i++]));
        if (end === "close") c.close();
        else c.error(Object.assign(new Error("read ECONNRESET"), { code: "ECONNRESET" }));
      },
    });
  };
  const clientText = (raw: string) => {
    let text = "";
    for (const line of raw.split("\n")) {
      const t = line.trim();
      if (!t.startsWith("data:")) continue;
      const payload = t.slice(5).trim();
      if (!payload || payload === "[DONE]") continue;
      try {
        const content = JSON.parse(payload)?.choices?.[0]?.delta?.content;
        if (typeof content === "string") text += content;
      } catch {
        // a broken line is dropped, as a client does
      }
    }
    return text;
  };
  const run = async (sent: string[], answer: (prefill: string) => string) => {
    let t = 0;
    let asked = 0;
    const out = createRecoverableStream(upstream(sent, "reset"), async () => null, {
      finalize: () => {},
      now: () => (t += 1000),
      continueStream: async (prefill: string) => {
        asked++;
        return upstream([delta(answer(prefill)), finish, done], "close");
      },
      maxContinuations: 2,
    });
    const reader = out.getReader();
    let raw = "";
    for (;;) {
      const r = await reader.read().catch(() => ({ done: true, value: undefined }));
      if (r.done) break;
      raw += dec.decode(r.value, { stream: true });
    }
    return { raw, text: clientText(raw), asked };
  };
  const head = "The answer is 42 because ";
  const resume = await run([delta(head)], () => "it is the answer.");
  check(
    "continuation: a resume with no overlap is stitched on",
    resume.text === `${head}it is the answer.` && resume.raw.endsWith(done),
    JSON.stringify(resume.text)
  );
  const repeat = await run([delta(head)], () => `${head}it is the answer.`);
  check(
    "continuation: a resume that repeats what was sent adds only the rest",
    repeat.text === `${head}it is the answer.`,
    JSON.stringify(repeat.text)
  );
  const restart = await run([delta(head)], () => "The answer is 41, since nothing else fits.");
  check(
    "continuation: a restart that says something else is not glued on",
    restart.text === head && restart.raw.endsWith(done),
    JSON.stringify(restart.text)
  );
  const empty = await run([delta("")], () => "x");
  check("continuation: a stream with nothing sent still ends", empty.raw.length > 0);
}

// ── 2. Own entries only, successors off unless switched on ────────────────────────────────
{
  const { resolveProviderAlias } = await import("../../open-sse/services/providerAlias.ts");
  const { resolveProviderModelAlias, hasProviderModelAlias } = await import(
    "../../open-sse/services/modelCanonicalization.ts"
  );
  const { resolveModelAliasWithKind, setCustomAliases, setRetiredModelSuccessorsEnabled } =
    await import("../../open-sse/services/modelDeprecation.ts");
  const names = ["constructor", "__proto__", "toString", "hasOwnProperty"];
  check(
    "alias: a provider named like an object property resolves to itself",
    names.every((n) => resolveProviderAlias(n) === n),
    names.map((n) => typeof resolveProviderAlias(n)).join(",")
  );
  check(
    "alias: a model named like an object property is not rewritten",
    names.every(
      (n) =>
        resolveProviderModelAlias("anthropic", n) === n &&
        resolveProviderModelAlias(n, n) === n &&
        !hasProviderModelAlias(n, "constructor")
    )
  );
  setCustomAliases({});
  check(
    "alias: a property name is no built-in or custom alias",
    names.every((n) => {
      const r = resolveModelAliasWithKind(n);
      return r.model === n && r.kind === null;
    })
  );
  setRetiredModelSuccessorsEnabled(false);
  const off = resolveProviderModelAlias("github", "gemini-3-pro");
  const spelling = resolveProviderModelAlias("anthropic", "claude-opus-4.7");
  setRetiredModelSuccessorsEnabled(true);
  const on = resolveProviderModelAlias("github", "gemini-3-pro");
  const retired = resolveModelAliasWithKind("claude-3-opus-20240229");
  setRetiredModelSuccessorsEnabled(false);
  check(
    "alias: a provider's successor applies only when switched on",
    off === "gemini-3-pro" && on === "gemini-3.1-pro-preview",
    `${off} / ${on}`
  );
  check("alias: a spelling of the same model always applies", spelling === "claude-opus-4-7");
  check(
    "alias: switched on, a retired name gets a successor that is still served",
    retired.kind === "successor" && retired.model === "claude-opus-4-8",
    JSON.stringify(retired)
  );
  const llama = resolveModelAliasWithKind("llama-3-8b");
  check(
    "alias: a different model is a successor, so it is off by default",
    llama.model === "llama-3-8b" && llama.kind === null,
    JSON.stringify(llama)
  );
}

// ── 3. Dedup hash: every field, tenants and server decisions apart ────────────────────────
{
  const { computeRequestHash } = await import("../../open-sse/services/requestDedup.ts");
  const body = { model: "example/m", temperature: 0, messages: [{ role: "user", content: "hi" }] };
  const plain = computeRequestHash(body);
  const a = computeRequestHash(body, "key-a:conn-1");
  const b = computeRequestHash(body, "key-b:conn-1");
  check("dedup: no tenant keeps the plain 16-character hash", /^[0-9a-f]{16}$/.test(plain));
  check(
    "dedup: two API keys never share a hash",
    a !== b && a.startsWith("key-a:conn-1.") && a.endsWith(plain)
  );
  const ctx = (effort: string) =>
    computeRequestHash(body, "k", { originModel: "m", resolvedThinkingEffort: effort });
  check("dedup: a different server-side effort is another hash", ctx("low") !== ctx("high"));
  check(
    "dedup: a field outside the old list (top_k) still counts",
    computeRequestHash({ ...body, top_k: 1 }) !== computeRequestHash({ ...body, top_k: 40 })
  );
  check("dedup: no body hashes without throwing", typeof computeRequestHash(undefined) === "string");
}

// ── 4. Cache sweeps pause while the server is idle ────────────────────────────────────────
{
  const files = [
    "open-sse/services/v0QuotaFetcher.ts",
    "open-sse/services/opencodeQuotaFetcher.ts",
    "open-sse/services/openrouterQuotaFetcher.ts",
    "open-sse/services/providerCooldownTracker.ts",
    "open-sse/services/reasoningCache.ts",
    "open-sse/services/usage/antigravity.ts",
    "open-sse/services/usage/antigravityWeeklyQuota.ts",
  ];
  const bare = files.filter((f) => {
    const text = readFileSync(f, "utf8");
    return /\bsetInterval\(/.test(text) || !text.includes("setIdleAwareInterval(");
  });
  check("idle: every cache sweep of these services is idle-aware", bare.length === 0, bare.join(" "));
}

// ── 5. Word obfuscation with a null content block ─────────────────────────────────────────
{
  const { applyTransformPipeline } = await import("../../open-sse/services/systemTransforms.ts");
  const body = {
    messages: [{ role: "user", content: [null, { type: "text", text: "a secret plan" }] }],
  };
  let threw = "";
  try {
    applyTransformPipeline(body as never, [{ kind: "obfuscate_words", words: ["secret"] }]);
  } catch (err) {
    threw = (err as Error).message;
  }
  const text = (body.messages[0].content[1] as { text: string }).text;
  check(
    "obfuscate: a null block is skipped and the text block is still changed",
    !threw && text !== "a secret plan" && text.replace(/‍/g, "") === "a secret plan",
    threw || JSON.stringify(text)
  );
}

// ── 6. Kimi: `utilization` is the share used ──────────────────────────────────────────────
{
  const { getKimiUsage } = await import("../../open-sse/services/usage/kimi.ts");
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async () =>
    new Response(JSON.stringify({ five_hour: { utilization: 30 } }), {
      status: 200,
      headers: { "content-type": "application/json" },
    })) as typeof fetch;
  try {
    const result = (await getKimiUsage(undefined, "test-key")) as {
      quotas?: Record<string, { used: number; remaining: number }>;
    };
    const q = result.quotas?.["session (5h)"];
    check(
      "kimi: utilization 30 is 30 used, 70 left",
      q?.used === 30 && q?.remaining === 70,
      JSON.stringify(q)
    );
  } finally {
    globalThis.fetch = realFetch;
  }
}

// ── Kimi Code live usages: the windows the dashboard and the quota window rule read ───────
{
  const { getKimiUsage } = await import("../../open-sse/services/usage/kimi.ts");
  const { setQuotaCache, isQuotaExhaustedForRequest, getQuotaBlockedUntil } = await import(
    "../../src/domain/quotaCache.ts"
  );
  const inHours = (h: number) => new Date(Date.now() + h * 3600_000).toISOString();
  const realFetch = globalThis.fetch;
  const payload = (used5h: string, monthRatio: number, codeRatio: number) => ({
    limits: [
      {
        window: { duration: 300, timeUnit: "TIME_UNIT_MINUTE" },
        detail: { limit: "100", used: used5h, resetTime: inHours(2) },
      },
    ],
    usages: {
      limit_5h: { used_ratio: Number(used5h) / 100, reset_time: inHours(2) },
      limit_month_total: { used_ratio: monthRatio, reset_time: inHours(300) },
      limit_month_code: { used_ratio: codeRatio, reset_time: inHours(400) },
    },
  });
  const usageOf = async (p: unknown) => {
    globalThis.fetch = (async () => new Response(JSON.stringify(p), { status: 200 })) as never;
    try {
      return (await getKimiUsage("", "sk-test", {})) as {
        quotas?: Record<string, { remainingPercentage: number; displayName?: string }>;
      };
    } finally {
      globalThis.fetch = realFetch;
    }
  };
  let n = 0;
  const account = (quotas: Record<string, unknown>) => {
    const id = `kimi-check-${n++}`;
    setQuotaCache(id, "kimi-coding", quotas, {}, {});
    return id;
  };

  const fresh = await usageOf(payload("20", 0.0795, 0));
  const keys = Object.keys(fresh.quotas || {}).sort().join(",");
  check("kimi: one 5h row, monthly and monthly code (no doubled 5h)", keys === "code_5h,monthly,monthly_code", keys);
  check(
    "kimi: 5h 80% left (limit - used), monthly 92.05% left, monthly code 100%",
    fresh.quotas?.code_5h?.remainingPercentage === 80 &&
      Math.abs((fresh.quotas?.monthly?.remainingPercentage ?? 0) - 92.05) < 0.01 &&
      fresh.quotas?.monthly_code?.remainingPercentage === 100,
    JSON.stringify(fresh.quotas)
  );
  check("kimi: the extra window is named Monthly (code)", fresh.quotas?.monthly_code?.displayName === "Monthly (code)");
  check("kimi: a fresh account is usable", !isQuotaExhaustedForRequest(account(fresh.quotas || {}), "kimi-coding", "kimi-k3"));

  const spent = await usageOf(payload("100", 1, 0));
  const spentId = account(spent.quotas || {});
  const until = getQuotaBlockedUntil(spentId, null);
  check(
    "kimi: 5h and monthly used up block until the monthly reset",
    isQuotaExhaustedForRequest(spentId, "kimi-coding", "kimi-k3") &&
      !!until &&
      new Date(until).getTime() > Date.now() + 299 * 3600_000,
    String(until)
  );

  const codeOnly = await usageOf(payload("10", 0.5, 1));
  const codeId = account(codeOnly.quotas || {});
  const codeUntil = getQuotaBlockedUntil(codeId, null);
  check(
    "kimi: only the monthly code window used up still blocks, until its own reset",
    isQuotaExhaustedForRequest(codeId, "kimi-coding", "kimi-k3") &&
      !!codeUntil &&
      new Date(codeUntil).getTime() > Date.now() + 399 * 3600_000,
    String(codeUntil)
  );
}

process.exit(failed > 0 ? 1 : 0);
