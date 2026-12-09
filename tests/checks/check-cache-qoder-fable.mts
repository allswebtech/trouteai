// Two cached-token and prompt-cache fixes for single providers:
// - Qoder usage view: when the usage API rejects the cached job token (401/403), the token is
//   dropped and the PAT exchanged once more, so the view recovers without a restart; a second
//   rejection gives the message and still drops the token. Job-token TTLs are read in seconds or
//   milliseconds and held between 1 minute and 24 hours.
// - Claude (Anthropic OAuth): Fable 5 / 5.1 / 5.2, Mythos, Sonnet 5.5 and Haiku 5.5 agent requests
//   carry the mid-conversation-system beta, like Opus, because their system turns are kept in the
//   messages (prompt cache prefix kept); context-1m stays Opus-only, Sonnet 5 gets neither.
// Run from the repository root:
//   DATA_DIR=$(mktemp -d) npx tsx --tsconfig tsconfig.json tests/checks/check-cache-qoder-fable.mts
process.on("warning", () => {});
for (const k of ["log", "info", "warn", "debug", "error"] as const) console[k] = () => {};

const qoderCli = await import("../../open-sse/services/qoderCli.ts");
const { getQoderUsage } = await import("../../open-sse/services/usage/qoder.ts");
const { selectBetaFlags } = await import("../../open-sse/executors/claudeIdentity.ts");

let failed = 0;
const check = (name: string, ok: boolean, detail = "") => {
  if (!ok) failed++;
  process.stdout.write(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}\n`);
};

// ── Qoder job-token TTL ──
{
  const ttl = (v: unknown) =>
    qoderCli.parseQoderJobTokenResponse({ data: { jobToken: "jt-x", expires_in: v } })?.expiresInMs;
  const H = 60 * 60 * 1000;
  check("seconds are read as seconds", ttl(3600) === H);
  check("milliseconds are read as milliseconds", ttl(86_400_000) === 24 * H);
  check("a month is held to 24 h", ttl(30 * 24 * 3600) === 24 * H);
  check("a huge millisecond value is held to 24 h", ttl(1e12) === 24 * H);
  check("a tiny TTL is raised to 1 minute", ttl(5) === 60_000);
  check("no TTL keeps the 23 h default", ttl(undefined) === 23 * H);
}

// ── Qoder usage recovers from a dead cached job token ──
{
  const calls: string[] = [];
  let exchanges = 0;
  let statusAnswers: number[] = [];
  globalThis.fetch = (async (url: string, init?: RequestInit) => {
    if (String(url).includes("jobToken/exchange")) {
      exchanges++;
      calls.push("exchange");
      return Response.json({ data: { jobToken: `jt-${exchanges}`, expires_in: 86_400 } });
    }
    const auth = new Headers(init?.headers).get("authorization") ?? "";
    calls.push(`status ${auth.replace("Bearer ", "")}`);
    const code = statusAnswers.shift() ?? 200;
    return code === 200
      ? Response.json({ userType: "pro", quota: {} })
      : new Response("no", { status: code });
  }) as typeof fetch;

  qoderCli.__clearQoderJobTokenCache();
  statusAnswers = [200];
  await getQoderUsage("pt-test-pat");
  check(
    "first view exchanges once and asks the API",
    calls.join(",") === "exchange,status jt-1",
    calls.join(",")
  );

  calls.length = 0;
  statusAnswers = [401, 200];
  const recovered = (await getQoderUsage("pt-test-pat")) as { message?: string };
  check(
    "a rejected cached token is dropped and the PAT exchanged again",
    calls.join(",") === "status jt-1,exchange,status jt-2" && !recovered.message,
    calls.join(",")
  );

  calls.length = 0;
  statusAnswers = [403, 403];
  const rejected = (await getQoderUsage("pt-test-pat")) as { message?: string };
  check(
    "a second rejection answers with the message",
    /rejected/.test(rejected.message ?? "") &&
      calls.join(",") === "status jt-2,exchange,status jt-3",
    calls.join(",")
  );
  calls.length = 0;
  statusAnswers = [200];
  await getQoderUsage("pt-test-pat");
  check(
    "and the next view exchanges again",
    calls.join(",") === "exchange,status jt-4",
    calls.join(",")
  );

  calls.length = 0;
  statusAnswers = [401];
  const direct = (await getQoderUsage("jt-direct-token")) as { message?: string };
  check(
    "a job token given directly is not retried",
    calls.join(",") === "status jt-direct-token" && /rejected/.test(direct.message ?? ""),
    calls.join(",")
  );
}

// ── Mid-conversation system beta ──
{
  const agent = (model: string) =>
    selectBetaFlags(
      {
        model,
        system: "You are a coding agent.",
        tools: [{ name: "read", input_schema: { type: "object" } }],
      },
      model
    ).split(",");
  const has = (model: string, flag: string) => agent(model).includes(flag);
  const MID = "mid-conversation-system-2026-04-07";
  for (const m of [
    "claude-fable-5",
    "claude-fable-5-1",
    "claude-fable-5.2",
    "claude-mythos-5",
    "claude-sonnet-5-5",
    "claude-haiku-5-5",
  ]) {
    check(`${m} agent gets the mid-conversation-system beta`, has(m, MID));
    check(`${m} does not get context-1m`, !has(m, "context-1m-2025-08-07"));
  }
  check("Opus keeps the beta", has("claude-opus-5", MID));
  check("Opus keeps context-1m", has("claude-opus-4-8", "context-1m-2025-08-07"));
  check("Sonnet 5 gets no mid-conversation beta", !has("claude-sonnet-5", MID));
  check(
    "a Fable request without tools is not an agent and gets no beta",
    !selectBetaFlags({ model: "claude-fable-5", system: "x" }, "claude-fable-5").includes(MID)
  );
}

process.stdout.write(failed ? `\n${failed} check(s) FAILED\n` : "\nAll checks passed\n");
process.exit(failed ? 1 : 0);
